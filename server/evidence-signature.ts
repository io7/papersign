import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "./db.js";
import { config } from "./config.js";
import { audit } from "./schema.js";
import { evidenceSignatures } from "./evidence-schema.js";
import {
  loadEvidenceSigningKey,
  signManifestFingerprint,
  verifyManifestSignature,
  type EvidenceSigningKey,
} from "./evidence-signature-core.js";
export {
  loadEvidenceSigningKey,
  verifyManifestSignature,
} from "./evidence-signature-core.js";
export type {
  ManifestSignature,
  EvidenceSigningKey,
} from "./evidence-signature-core.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, "select">;

let loaded: { path: string; key: EvidenceSigningKey } | undefined;

/** The configured key, read once. Throws if EVIDENCE_SIGNING_KEY is set but unusable. */
export function evidenceSigningKey(path = config.EVIDENCE_SIGNING_KEY) {
  if (!path) return undefined;
  if (loaded?.path === path) return loaded.key;
  let pem: Buffer;
  try {
    pem = readFileSync(path);
  } catch {
    throw new Error(
      "EVIDENCE_SIGNING_KEY is set, but PaperSign cannot read that file.",
    );
  }
  loaded = { path, key: loadEvidenceSigningKey(pem) };
  return loaded.key;
}

/**
 * Sign a completed record's manifest fingerprint once. Called in the same
 * transaction as canonical finalization, and by the backfill script.
 * Returns the stored signature; an existing one for the same manifest is kept.
 */
export async function signEvidenceManifest(
  tx: Transaction,
  documentId: string,
  manifestSha256: string,
  key: EvidenceSigningKey,
  now = new Date(),
) {
  await tx.execute(
    sql`select id from document where id = ${documentId} for update`,
  );
  const [existing] = await tx
    .select()
    .from(evidenceSignatures)
    .where(eq(evidenceSignatures.documentId, documentId))
    .limit(1);
  if (existing) {
    if (existing.manifestSha256 !== manifestSha256)
      throw new Error(
        "This record already has a manifest signature for a different manifest.",
      );
    return { row: existing, created: false };
  }
  const body = signManifestFingerprint(key, {
    documentId,
    manifestSha256,
    signedAt: now,
  });
  // Never store a signature that does not verify with its own key.
  verifyManifestSignature(body, { documentId, manifestSha256 }, key.keyId);
  const [row] = await tx
    .insert(evidenceSignatures)
    .values({
      documentId,
      manifestSha256,
      algorithm: body.algorithm,
      keyId: body.keyId,
      body,
    })
    .returning();
  await tx.insert(audit).values({
    id: randomUUID(),
    documentId,
    actor: "system:evidence-signature",
    event: "evidence_manifest_signed",
    details: {
      manifestSha256,
      algorithm: body.algorithm,
      keyId: body.keyId,
    },
  });
  return { row, created: true };
}

export async function evidenceSignatureFor(
  documentId: string,
  reader: Reader = db,
) {
  const [row] = await reader
    .select()
    .from(evidenceSignatures)
    .where(eq(evidenceSignatures.documentId, documentId))
    .limit(1);
  return row;
}
