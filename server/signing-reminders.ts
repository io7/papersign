import { and, eq, gt, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { audit, documents, invitations, user } from "./schema.js";
import { config, emailEnabled } from "./config.js";
import { sendSecurityMail } from "./mail.js";
import { sendSigningEmail } from "./signing-mail-limit.js";
import { documentNameInMail, nameInMail } from "./single-line.js";
import { emailHtml } from "./email-design.js";
import { signingLinkText } from "./signing-link.js";

/** The reminder goes out when this much of the current signer's link is left. */
export const REMINDER_LEAD_MS = 2 * 86400_000;

type Invitation = typeof invitations.$inferSelect;
type Owner = { name: string; email: string };

/** The one reminder the current signer gets before their link expires. */
export function reminderMail(
  invitation: Invitation,
  documentName: string,
  ownerName: string,
) {
  const link = signingLinkText(invitation);
  const text = `Hello ${nameInMail(invitation.name, "there")},\n\n${ownerName} is waiting for your signature on “${documentName}”.\n\n${link.text}`;
  return {
    to: invitation.email,
    subject: `Reminder: ${ownerName} is waiting for your signature on ${documentName}`,
    text,
    html: emailHtml(text, {
      heading: "A reminder to sign",
      preview: `${ownerName} is waiting for your signature on ${documentName}.`,
      action: { label: "Review document", url: link.url },
    }),
  };
}

/** Tells the owner that the current signer's link has expired. */
export function expiryNoticeMail(
  owner: Owner,
  invitation: Invitation,
  documentId: string,
  documentName: string,
) {
  const url = `${config.APP_URL}/documents/${documentId}`;
  const text = `Hello ${owner.name},\n\n${invitation.name}'s signing link for “${documentName}” expired on ${invitation.expiresAt.toISOString().slice(0, 10)}. Signing has stopped until you renew the link or revoke the request.\n\nOpen the document:\n${url}\n\nPaperSign`;
  return {
    to: owner.email,
    subject: `${invitation.name}'s signing link for ${documentName} has expired`,
    text,
    html: emailHtml(text, {
      heading: "A signing link has expired",
      preview: `${invitation.name} can no longer sign ${documentName}.`,
      action: { label: "Open document", url },
    }),
  };
}

/**
 * Claims one email for the link's current expiry and returns the request as
 * claimed. The update only succeeds once per expiry, so two workers, or a check
 * that runs again, never send it twice. It rechecks the time window, so a link
 * renewed in the meantime is not claimed. A new expiry (a renewed link or an
 * opened turn) allows a new email.
 */
async function claim(
  id: string,
  column: "reminderSentFor" | "expiryNoticeSentFor",
  window: SQL,
) {
  const [claimed] = await db
    .update(invitations)
    .set({ [column]: sql`${invitations.expiresAt}` })
    .where(
      and(
        eq(invitations.id, id),
        eq(invitations.state, "pending"),
        window,
        sql`${invitations[column]} is distinct from ${invitations.expiresAt}`,
      ),
    )
    .returning();
  return claimed;
}

const historyEntry = (invitation: Invitation) => ({
  documentId: invitation.documentId,
  actor: "system:pdf-worker",
  details: {
    invitationId: invitation.id,
    signingOrder: invitation.signingOrder,
    expiresAt: invitation.expiresAt.toISOString(),
  },
});

async function sendExpiryNotice(
  invitation: Invitation,
  mail: ReturnType<typeof expiryNoticeMail>,
) {
  let event = "expiry_notice_sent";
  try {
    await sendSecurityMail({ ...mail, label: "Expired link notice" });
  } catch {
    event = "expiry_notice_failed";
  }
  await db
    .insert(audit)
    .values({ id: randomUUID(), ...historyEntry(invitation), event });
}

/**
 * Finds the current signer of every waiting document (pending, with no earlier
 * pending signer) and sends at most one email for their link's expiry: a
 * reminder to the signer when two days or less are left, or a notice to the
 * owner once the link has expired. Signers whose turn has not opened get
 * nothing, and the owner gets nothing about their own link. The worker calls
 * this in its ten-second check; each outcome is kept in the document history,
 * and a failed email is not tried again.
 */
export async function processSigningReminders(): Promise<void> {
  if (!emailEnabled) return;
  const now = new Date();
  const reminderFrom = new Date(now.getTime() + REMINDER_LEAD_MS);
  const reminderWindow = and(
    gt(invitations.expiresAt, now),
    lte(invitations.expiresAt, reminderFrom),
  )!;
  const expiredWindow = lte(invitations.expiresAt, now);
  const due = await db
    .select({ invitation: invitations, document: documents, owner: user })
    .from(invitations)
    .innerJoin(documents, eq(documents.id, invitations.documentId))
    .innerJoin(user, eq(user.id, documents.userId))
    .where(
      and(
        eq(invitations.state, "pending"),
        eq(documents.status, "awaiting"),
        isNull(documents.deletedAt),
        ne(invitations.email, sql`lower(${user.email})`),
        // No earlier request holds the queue: none pending, and no decline
        // the owner has yet to continue without.
        sql`not exists (select 1 from invitation earlier where earlier.document_id = ${invitations.documentId} and (earlier.state = 'pending' or (earlier.state = 'declined' and earlier.continued_without_at is null)) and earlier.signing_order < ${invitations.signingOrder})`,
        or(
          and(
            reminderWindow,
            sql`${invitations.reminderSentFor} is distinct from ${invitations.expiresAt}`,
          ),
          and(
            expiredWindow,
            sql`${invitations.expiryNoticeSentFor} is distinct from ${invitations.expiresAt}`,
          ),
        ),
      ),
    )
    .limit(100);
  for (const { invitation, document, owner } of due) {
    if (invitation.expiresAt > now) {
      const claimed = await claim(
        invitation.id,
        "reminderSentFor",
        reminderWindow,
      );
      if (!claimed) continue;
      await sendSigningEmail(
        owner.id,
        {
          ...reminderMail(
            claimed,
            documentNameInMail(document.name),
            nameInMail(owner.name, "The sender"),
          ),
          label: "Signing reminder",
        },
        {
          ...historyEntry(claimed),
          sent: "reminder_sent",
          failed: "reminder_failed",
        },
      ).catch(() => {}); // The history says that it failed, or an alert does.
    } else {
      const claimed = await claim(
        invitation.id,
        "expiryNoticeSentFor",
        expiredWindow,
      );
      if (!claimed) continue;
      await sendExpiryNotice(
        claimed,
        expiryNoticeMail(owner, claimed, document.id, document.name),
      );
    }
  }
}
