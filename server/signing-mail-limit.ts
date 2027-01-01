import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { config } from "./config.js";
import { db } from "./db.js";
import { mailboxOf } from "./mailbox.js";
import { audit, documents, invitations } from "./schema.js";

/** Emails one account can have sent to the same signer in 24 hours. */
export const DAILY_EMAILS_PER_SIGNER = 10;
export const DAILY_EMAILS_USED_UP =
  "This account has sent as many signing emails as it can in 24 hours. Copy the signing link instead, or send the email tomorrow.";

// Each of these is one email to somebody the owner invited.
const SENT = ["invitation_email_accepted", "turn_email_sent", "reminder_sent"];

/**
 * Whether this account may have another email sent to this signer now. A sender
 * chooses the address and their own name, so without a limit an account could
 * use PaperSign to send mail to anyone. The count comes from the document
 * history, so it holds after a restart. Parallel requests can pass it by a few.
 */
export async function maySendSigningEmail(ownerId: string, email: string) {
  const [sent] = await db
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
        inArray(audit.event, SENT),
        gt(audit.createdAt, sql`now() - interval '24 hours'`),
      ),
    );
  return (
    sent.all < config.DAILY_SIGNING_EMAILS &&
    sent.toSigner < DAILY_EMAILS_PER_SIGNER
  );
}
