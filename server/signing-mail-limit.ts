import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { reportError } from "./alerts.js";
import { config } from "./config.js";
import { db } from "./db.js";
import { sendSecurityMail, type SecurityMail } from "./mail.js";
import { mailboxOf } from "./mailbox.js";
import { audit, documents, invitations } from "./schema.js";

/** Emails one account can have sent to the same signer in 24 hours. */
export const DAILY_EMAILS_PER_SIGNER = 10;
export const DAILY_EMAILS_USED_UP =
  "This account has sent as many signing emails as it can in 24 hours. Copy the signing link instead, or send the email tomorrow.";

// Each of these is one email to somebody the owner invited.
const SENT = [
  "invitation_email_accepted",
  "turn_email_sent",
  "reminder_sent",
] as const;
// What the history says until the outcome of an email is known. It counts too.
const SENDING = "signing_email_sending";
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Whether this account may have another email sent to this signer now. A sender
 * chooses the address and their own name, so without a limit an account could
 * use PaperSign to send mail to anyone. The count comes from the document
 * history, so it holds after a restart.
 */
export async function maySendSigningEmail(
  ownerId: string,
  email: string,
  reader: typeof db | Transaction = db,
) {
  const [sent] = await reader
    .select({
      all: sql<number>`count(*)::int`,
      toSigner: sql<number>`count(*) filter (where ${mailboxOf(invitations.email)} = ${mailboxOf(email)})::int`,
    })
    .from(audit)
    .innerJoin(documents, eq(documents.id, audit.documentId))
    .leftJoin(
      invitations,
      sql`${invitations.id} = ${audit.details} ->> 'invitationId'`,
    )
    .where(
      and(
        eq(documents.userId, ownerId),
        inArray(audit.event, [...SENT, SENDING]),
        gt(audit.createdAt, sql`now() - interval '24 hours'`),
      ),
    );
  return (
    sent.all < config.DAILY_SIGNING_EMAILS &&
    sent.toSigner < DAILY_EMAILS_PER_SIGNER
  );
}

/**
 * Sends one email to a signer and keeps the outcome in the document history. It
 * is recorded, and so counted, before it is sent and under a lock for the
 * account: parallel requests cannot pass the limits. After a crash in between,
 * the history does not claim that it was sent. Throws when the account has used
 * up its emails or this one could not be sent.
 */
export async function sendSigningEmail(
  ownerId: string,
  mail: SecurityMail,
  record: {
    documentId: string;
    actor: string;
    sent: (typeof SENT)[number];
    failed: string;
    details: { invitationId: string } & Record<string, unknown>;
  },
) {
  const { sent, failed, ...entry } = record;
  const id = randomUUID();
  const historyFailed = (event: string, error: Error) =>
    void reportError(
      "history_write_failed",
      "Could not record a signing email in the document history",
      { documentId: entry.documentId, event, error: error.message },
    );
  const outcome = (event: string) =>
    db
      .update(audit)
      .set({ event })
      .where(eq(audit.id, id))
      .catch((error) => historyFailed(event, error));
  const allowed = await db
    .transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended('papersign:signing-mail:' || ${ownerId}, 0))`,
      );
      const may = await maySendSigningEmail(ownerId, mail.to, tx);
      await tx.insert(audit).values(
        may
          ? { ...entry, id, event: SENDING }
          : {
              ...entry,
              id,
              event: failed,
              details: { ...entry.details, reason: "daily_limit" },
            },
      );
      return may;
    })
    .catch((error) => {
      // An email that is not counted is not sent.
      historyFailed(SENDING, error);
      throw error;
    });
  if (!allowed)
    throw Object.assign(new Error(DAILY_EMAILS_USED_UP), {
      statusCode: 429,
      publicError: true,
    });
  try {
    await sendSecurityMail(mail);
  } catch (error) {
    await outcome(failed);
    throw error;
  }
  await outcome(sent);
}
