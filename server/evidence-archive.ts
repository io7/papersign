import { Readable } from "node:stream";
import { completedEvidence, verifiedEvidenceFile } from "./evidence.js";
import { canonicalJson } from "./evidence-core.js";
import { evidenceReport } from "./evidence-report.js";
import { offlineVerifierSource } from "./evidence-verifier.js";
import { eq } from "drizzle-orm";
import { db } from "./db.js";
import { evidenceTimestamps } from "./evidence-schema.js";
import type { ManifestTimestamp } from "./evidence-timestamp-core.js";
import { evidenceSignatureFor } from "./evidence-signature.js";
import { verifyManifestSignature } from "./evidence-signature-core.js";

/** Minimal POSIX ustar writer: fixed safe names, ordinary files, no compression/dependencies. */
export function tarHeader(name: string, size: number) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(name) ||
    name.includes("..") ||
    Buffer.byteLength(name) > 99 ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > 8_589_934_591
  )
    throw new Error("Invalid archive member.");
  const header = Buffer.alloc(512);
  const octal = (offset: number, width: number, value: number) =>
    header.write(
      value.toString(8).padStart(width - 1, "0") + "\0",
      offset,
      width,
      "ascii",
    );
  header.write(name, 0, 100, "utf8");
  octal(100, 8, 0o600);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  const checksum = header.reduce((sum, value) => sum + value, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

export async function buildEvidenceArchive(documentId: string) {
  const evidence = await completedEvidence(documentId);
  // Fail before response headers if any immutable file has been corrupted.
  for (const file of evidence.files)
    await verifiedEvidenceFile(file.fileKey, file.sha256);
  const signatureRow = await evidenceSignatureFor(documentId);
  if (signatureRow) {
    if (signatureRow.manifestSha256 !== evidence.receipt.manifestSha256)
      throw new Error(
        "The manifest signature belongs to a different evidence manifest.",
      );
    // Fail before response headers rather than ship a signature that fails offline.
    verifyManifestSignature(
      signatureRow.body,
      {
        documentId,
        manifestSha256: evidence.receipt.manifestSha256,
      },
      signatureRow.keyId,
    );
  }
  const metadata = [
    { name: "manifest.json", bytes: evidence.manifestBytes },
    {
      name: "receipt.json",
      bytes: Buffer.from(canonicalJson(evidence.receipt) + "\n"),
    },
    {
      name: "report.txt",
      bytes: Buffer.from(
        evidenceReport(evidence.manifest, evidence.receipt, signatureRow),
      ),
    },
    { name: "verify.mjs", bytes: Buffer.from(offlineVerifierSource()) },
  ];
  if (signatureRow)
    metadata.push({
      name: "signature.json",
      bytes: Buffer.from(canonicalJson(signatureRow.body) + "\n"),
    });
  const [timestampRow] = await db
    .select()
    .from(evidenceTimestamps)
    .where(eq(evidenceTimestamps.documentId, documentId))
    .limit(1);
  if (timestampRow) {
    if (timestampRow.manifestSha256 !== evidence.receipt.manifestSha256)
      throw new Error("Timestamp belongs to a different evidence manifest.");
    const timestampBytes = await verifiedEvidenceFile(
      timestampRow.fileKey,
      timestampRow.sha256,
    );
    const timestamp = JSON.parse(
      timestampBytes.toString("utf8"),
    ) as ManifestTimestamp;
    metadata.push({ name: "timestamp.json", bytes: timestampBytes });
    for (const [name, value] of [
      ["timestamp/request.tsq", timestamp.request],
      ["timestamp/response.tsr", timestamp.response],
      ["timestamp/token.der", timestamp.token],
    ] as const)
      metadata.push({ name, bytes: Buffer.from(value, "base64") });
    timestamp.certificates.forEach((value, index) =>
      metadata.push({
        name: `timestamp/certificate-${index}.der`,
        bytes: Buffer.from(value, "base64"),
      }),
    );
    timestamp.crls.forEach((value, index) =>
      metadata.push({
        name: `timestamp/revocation-${index}.crl`,
        bytes: Buffer.from(value, "base64"),
      }),
    );
  }
  async function* archive() {
    for (const file of metadata) {
      yield tarHeader(file.name, file.bytes.length);
      yield file.bytes;
      if (file.bytes.length % 512)
        yield Buffer.alloc(512 - (file.bytes.length % 512));
    }
    for (const file of evidence.files) {
      const bytes = await verifiedEvidenceFile(file.fileKey, file.sha256);
      yield tarHeader(file.name, bytes.length);
      yield bytes;
      if (bytes.length % 512) yield Buffer.alloc(512 - (bytes.length % 512));
    }
    yield Buffer.alloc(1024);
  }
  return { stream: Readable.from(archive()), receipt: evidence.receipt };
}
