import { and, asc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { audit, documents, invitations, user } from "./schema.js";
import { config, emailEnabled } from "./config.js";
import { sendSecurityMail } from "./mail.js";
import { documentNameInMail, nameInMail } from "./single-line.js";
import { emailHtml } from "./email-design.js";
import { unseal } from "./storage.js";

const COMPLETION_EVENTS = ["completion_email_sent", "completion_email_failed"];

type Recipient = {
  kind: "owner" | "signer";
  invitationId?: string;
  to: string;
  name: string;
  url: string;
};

/** The people on the document who did not sign it. */
export type Absent = { declined: string[]; revoked: string[] };

/**
 * The email that tells one person the document is complete. When someone
 * declined, or the sender revoked a request, it says that not everyone signed
 * and who did not, as the signing record does.
 */
export function completionMail(
  recipient: Recipient,
  documentName: string,
  ownerName: string,
  absent: Absent = { declined: [], revoked: [] },
) {
  if (absent.declined.length || absent.revoked.length)
    return finishedWithoutEveryoneMail(
      recipient,
      documentName,
      ownerName,
      absent,
    );
  const subject = `Everyone has signed ${documentName}`;
  if (recipient.kind === "owner") {
    const text = `Hello ${recipient.name},\n\nEveryone has signed “${documentName}”. The final PDF and the signing record are ready.\n\nOpen the document:\n${recipient.url}\n\nPaperSign`;
    return {
      to: recipient.to,
      subject,
      text,
      html: emailHtml(text, {
        heading: "Everyone has signed",
        preview: `${documentName} is complete.`,
        action: { label: "Open document", url: recipient.url },
      }),
    };
  }
  const text = `Hello ${recipient.name},\n\nEveryone has signed “${documentName}” from ${ownerName}. You can download the final PDF and your signing record from your signing page:\n${recipient.url}\n\nPaperSign checks that it is you before it opens the record.\n\nPaperSign`;
  return {
    to: recipient.to,
    subject,
    text,
    html: emailHtml(text, {
      heading: "The document is complete",
      preview: `Everyone has signed ${documentName}.`,
      action: { label: "Get the final PDF", url: recipient.url },
    }),
  };
}

function finishedWithoutEveryoneMail(
  recipient: Recipient,
  documentName: string,
  ownerName: string,
  { declined, revoked }: Absent,
) {
  const subject = `Signing has finished for ${documentName}`;
  const reasons: string[] = [];
  if (declined.length === 1) reasons.push(`${declined[0]} declined`);
  if (declined.length > 1) reasons.push(`${declined.join(", ")} each declined`);
  if (revoked.length)
    reasons.push(`the request to ${revoked.join(", ")} was withdrawn`);
  const notEveryone = `Not everyone signed: ${reasons.join(", and ")}. Only the people listed as signed in the signing record signed it.`;
  if (recipient.kind === "owner") {
    const text = `Hello ${recipient.name},\n\nSigning has finished for “${documentName}”. ${notEveryone} The final PDF and the signing record are ready.\n\nOpen the document:\n${recipient.url}\n\nPaperSign`;
    return {
      to: recipient.to,
      subject,
      text,
      html: emailHtml(text, {
        heading: "Signing has finished",
        preview: `${documentName} is finished. Not everyone signed.`,
        action: { label: "Open document", url: recipient.url },
      }),
    };
  }
  const text = `Hello ${recipient.name},\n\nSigning has finished for “${documentName}” from ${ownerName}. ${notEveryone} You can download the final PDF and your signing record from your signing page:\n${recipient.url}\n\nPaperSign checks that it is you before it opens the record.\n\nPaperSign`;
  return {
    to: recipient.to,
    subject,
    text,
    html: emailHtml(text, {
      heading: "Signing has finished",
      preview: `${documentName} is finished. Not everyone signed.`,
      action: { label: "Get the final PDF", url: recipient.url },
    }),
  };
}

/**
 * Emails the owner and every signer once a signed document's final PDF is
 * ready, so nobody has to come back and check. The owner gets the document
 * page, each signer their own signing page, where the final PDF and the
 * signing record open after PaperSign has checked who they are. A person on
 * the document twice (the owner who also signed) gets one email. Nothing is
 * sent when the owner finished the document alone, or when the document
 * already has a completion email in its history, so a repeated call sends
 * nothing twice. The worker calls this after it has committed the final PDF,
 * so a failed email never undoes it; each outcome is kept in the history.
 */
export async function emailCompletion(documentId: string): Promise<void> {
  if (!emailEnabled) return;
  const document = await db.query.documents.findFirst({
    where: eq(documents.id, documentId),
  });
  if (!document || document.status !== "completed" || document.deletedAt)
    return;
  const earlier = await db
    .select({ id: audit.id })
    .from(audit)
    .where(
      and(
        eq(audit.documentId, documentId),
        inArray(audit.event, COMPLETION_EVENTS),
      ),
    )
    .limit(1);
  if (earlier.length) return;
  const requests = await db
    .select()
    .from(invitations)
    .where(eq(invitations.documentId, documentId))
    .orderBy(asc(invitations.signingOrder));
  const signers = requests.filter((request) => request.state === "signed");
  if (!signers.length) return;
  // People who did not sign get no completion email; the others hear who it was.
  const names = (state: string) =>
    requests
      .filter((request) => request.state === state)
      .map((request) => nameInMail(request.name, "a signer"));
  const absent = { declined: names("declined"), revoked: names("revoked") };
  const owner = await db.query.user.findFirst({
    where: eq(user.id, document.userId),
  });
  const recipients: Recipient[] = [];
  const addresses = new Set<string>();
  if (owner) {
    addresses.add(owner.email.toLowerCase());
    recipients.push({
      kind: "owner",
      to: owner.email,
      name: owner.name,
      url: `${config.APP_URL}/documents/${document.id}`,
    });
  }
  for (const signer of signers) {
    const address = signer.email.toLowerCase();
    if (addresses.has(address)) continue;
    addresses.add(address);
    recipients.push({
      kind: "signer",
      invitationId: signer.id,
      to: signer.email,
      name: nameInMail(signer.name, "there"),
      url: `${config.APP_URL}/sign/${unseal(signer.sealedToken)}`,
    });
  }
  const ownerName = nameInMail(owner?.name, "the sender");
  for (const recipient of recipients) {
    let event = "completion_email_sent";
    try {
      await sendSecurityMail({
        ...completionMail(
          recipient,
          recipient.kind === "owner"
            ? document.name
            : documentNameInMail(document.name),
          ownerName,
          absent,
        ),
        label: "Completion email",
      });
    } catch {
      event = "completion_email_failed";
    }
    await db.insert(audit).values({
      id: randomUUID(),
      documentId,
      actor: "system:pdf-worker",
      event,
      details: {
        recipient: recipient.kind,
        ...(recipient.invitationId
          ? { invitationId: recipient.invitationId }
          : {}),
      },
    });
  }
}
