import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { db } from "./db.js";
import { audit, documents, invitations, user } from "./schema.js";
import { config, emailEnabled } from "./config.js";
import { sendSecurityMail } from "./mail.js";
import { emailHtml } from "./email-design.js";
import { reportError } from "./alerts.js";

type Invitation = typeof invitations.$inferSelect;

/** Tells the owner that a signer declined, with their reason, and what to do next. */
export function declineMail(
  owner: { name: string; email: string },
  invitation: Invitation,
  documentId: string,
  documentName: string,
) {
  const url = `${config.APP_URL}/documents/${documentId}`;
  let reason = "They did not give a reason.";
  if (invitation.declineReason)
    reason = `Their reason: “${invitation.declineReason}”`;
  const text = `Hello ${owner.name},\n\n${invitation.name} (${invitation.email}) declined to sign “${documentName}”.\n\n${reason}\n\nSigning has stopped. Open the document to cancel it or to continue without ${invitation.name}:\n${url}\n\nPaperSign`;
  return {
    to: owner.email,
    subject: `${invitation.name} declined to sign ${documentName}`,
    text,
    html: emailHtml(text, {
      heading: "A signer declined",
      preview: `${invitation.name} declined to sign ${documentName}.`,
      action: { label: "Open document", url },
    }),
  };
}

async function emailOwner(invitation: Invitation, log: FastifyBaseLogger) {
  if (!emailEnabled) return;
  const document = await db.query.documents.findFirst({
    where: eq(documents.id, invitation.documentId),
  });
  if (!document || document.deletedAt) return;
  const owner = await db.query.user.findFirst({
    where: eq(user.id, document.userId),
  });
  // The owner does not need an email about declining their own request.
  if (!owner || owner.email.toLowerCase() === invitation.email.toLowerCase())
    return;
  let event = "decline_email_sent";
  try {
    await sendSecurityMail({
      ...declineMail(owner, invitation, document.id, document.name),
      label: "Decline notice",
    });
  } catch {
    event = "decline_email_failed";
    log.warn(
      { documentId: document.id, invitationId: invitation.id },
      "Could not tell the owner about a decline",
    );
  }
  await db.insert(audit).values({
    id: randomUUID(),
    documentId: document.id,
    actor: invitation.id,
    event,
    details: {
      invitationId: invitation.id,
      signingOrder: invitation.signingOrder,
    },
  });
}

/**
 * Emails the owner after the decline commits, so a failed email never undoes
 * it. The outcome is kept in the document history.
 */
export function emailOwnerAboutDeclineLater(
  invitation: Invitation,
  log: FastifyBaseLogger,
) {
  void emailOwner(invitation, log).catch((error) => {
    log.warn(
      { documentId: invitation.documentId },
      "Could not record the decline email",
    );
    void reportError(
      "decline_email_check_failed",
      "Could not tell the owner about a decline",
      { documentId: invitation.documentId, error: error.message },
    );
  });
}
