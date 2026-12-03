// Sign completed records that have no post-quantum manifest signature yet,
// for example records completed before EVIDENCE_SIGNING_KEY was set.
//   sign-evidence.js <document-id>   one record
//   sign-evidence.js --all           every complete record without a signature
// Existing signatures are never replaced.
import { and, eq, isNull } from "drizzle-orm";
import { db, pool } from "../server/db.js";
import { exportsTable } from "../server/schema.js";
import { evidenceSignatures } from "../server/evidence-schema.js";
import { completedEvidence } from "../server/evidence.js";
import {
  evidenceSigningKey,
  signEvidenceManifest,
} from "../server/evidence-signature.js";

const target = process.argv[2] ?? "";
try {
  if (target !== "--all" && !/^[a-f0-9-]{36}$/.test(target))
    throw new Error(
      "Usage: node dist-server/scripts/sign-evidence.js <document-id> | --all",
    );
  const key = evidenceSigningKey();
  if (!key) throw new Error("Set EVIDENCE_SIGNING_KEY first.");
  const documentIds =
    target === "--all"
      ? (
          await db
            .select({ documentId: exportsTable.documentId })
            .from(exportsTable)
            .leftJoin(
              evidenceSignatures,
              eq(evidenceSignatures.documentId, exportsTable.documentId),
            )
            .where(
              and(
                eq(exportsTable.canonical, true),
                eq(exportsTable.state, "ready"),
                eq(exportsTable.evidenceComplete, true),
                isNull(evidenceSignatures.documentId),
              ),
            )
        ).map((row) => row.documentId)
      : [target];
  documentIds.splice(0, documentIds.length, ...new Set(documentIds));
  let signed = 0,
    failed = 0;
  for (const documentId of documentIds) {
    try {
      const result = await db.transaction(async (tx) => {
        const evidence = await completedEvidence(documentId, tx, {
          verifyStoredFiles: true,
        });
        return signEvidenceManifest(
          tx,
          documentId,
          evidence.receipt.manifestSha256,
          key,
        );
      });
      if (result.created) signed++;
      console.log(
        `${documentId}: ${result.created ? "signed" : "already signed"} (${result.row.manifestSha256})`,
      );
    } catch (error) {
      failed++;
      console.error(`${documentId}: not signed. ${(error as Error).message}`);
    }
  }
  console.log(
    `Signed ${signed} of ${documentIds.length} records with ${key.algorithm}, key id ${key.keyId}.`,
  );
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
