import { and, eq } from "drizzle-orm";
import { config } from "./config.js";
import { db } from "./db.js";
import { documents, evidenceRecords, invitations } from "./schema.js";

type Reader = Pick<typeof db, "select">;
type ExportTarget = { documentId: string; revision: number };

/** Whether a consent record exists: an invited signer's or the owner's own. */
export async function hasAcceptance(documentId: string, reader: Reader = db) {
  const [acceptance] = await reader
    .select({ id: evidenceRecords.id })
    .from(evidenceRecords)
    .where(
      and(
        eq(evidenceRecords.documentId, documentId),
        eq(evidenceRecords.kind, "acceptance"),
      ),
    )
    .limit(1);
  return Boolean(acceptance);
}

/** Like hasAcceptance, but counts signatures from before consent was recorded. */
export async function signedByAnyone(documentId: string, reader: Reader = db) {
  if (await hasAcceptance(documentId, reader)) return true;
  const [signed] = await reader
    .select({ id: invitations.id })
    .from(invitations)
    .where(
      and(
        eq(invitations.documentId, documentId),
        eq(invitations.state, "signed"),
      ),
    )
    .limit(1);
  return Boolean(signed);
}

/**
 * Whether an export shows signatures. A download prepared from a draft stays
 * unsigned when people sign later: finishing a document moves its revision.
 */
export async function isSignedExport(
  target: ExportTarget,
  reader: Reader = db,
) {
  const [document] = await reader
    .select({ revision: documents.revision })
    .from(documents)
    .where(eq(documents.id, target.documentId));
  return (
    document?.revision === target.revision &&
    (await signedByAnyone(target.documentId, reader))
  );
}

/**
 * The organization seal tells a reader that this is the finished, signed
 * document. So it belongs only on the final revision of a completed document
 * with an acceptance: never on a draft or a cancelled document.
 */
export async function maySeal(target: ExportTarget, reader: Reader = db) {
  const [document] = await reader
    .select({ status: documents.status, revision: documents.revision })
    .from(documents)
    .where(eq(documents.id, target.documentId));
  return (
    document?.status === "completed" &&
    document.revision === target.revision &&
    (await hasAcceptance(target.documentId, reader))
  );
}

/** The seal policy a new export gets, or "" when it must not be sealed. */
export async function sealPolicyFor(target: ExportTarget, reader: Reader = db) {
  if (!config.SEAL_POLICY_ID) return "";
  return (await maySeal(target, reader)) ? config.SEAL_POLICY_ID : "";
}
