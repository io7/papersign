import { LINE_CONTROLS } from "./single-line.js";
import type { EvidenceManifest, EvidenceReceipt } from "../shared/evidence.js";

export const lineControls = LINE_CONTROLS;
/**
 * Each entry of the report is one line. Records from before names and reasons
 * were kept to one line may hold a line break; show it instead of following it.
 */
export function visibleLine(text: string) {
  return text.replace(
    lineControls,
    (character) =>
      "\\u" + character.codePointAt(0)!.toString(16).padStart(4, "0"),
  );
}

export function authenticationLine(auth: {
  method: string;
  verifiedAt?: string;
  checkedAt?: string;
  factor?: string;
}) {
  if (auth.method === "verified-account")
    return `Verified account email status checked at: ${auth.checkedAt}`;
  if (auth.method === "account-authenticator" && auth.factor === "session")
    return `Signed-in PaperSign account, confirmed with its authenticator, checked at: ${auth.verifiedAt}`;
  if (auth.method === "account-authenticator")
    return `PaperSign account authenticator code verified at: ${auth.verifiedAt}`;
  return `Mailbox code verified at: ${auth.verifiedAt}`;
}

/**
 * The signing record as text for people. Self-contained apart from the functions
 * above, because the offline verifier ships its source and rebuilds the report.
 * Change the format line together with the text, so that a verifier never
 * compares a report with the wording of another release.
 */
export function evidenceReport(
  manifest: EvidenceManifest,
  receipt: EvidenceReceipt,
  signature?: { algorithm: string; keyId: string },
) {
  const lines = [
    "PaperSign signing record",
    "Report format: papersign-report-v1",
    "",
    manifest.document.name,
    `Document: ${manifest.document.id}`,
    `Outcome: ${manifest.outcome}`,
    `Final PDF SHA-256: ${manifest.finalPdf.sha256}`,
    `Receipt fingerprint: ${receipt.manifestSha256}`,
    "",
    "Retain this receipt separately from PaperSign and this package.",
    "Extract this TAR package, then run with Node.js 24 or newer:",
    "  node verify.mjs . --receipt <your separately retained fingerprint>",
    "An acceptance fingerprint saved when signing can also be checked:",
    "  node verify.mjs . --acceptance <your acceptance fingerprint>",
    "",
    "An acceptance fingerprint anchors that person's review and acceptance only.",
    "Retain the final receipt fingerprint to anchor the whole completed record.",
    "",
    "verify.mjs also rebuilds this report from manifest.json and compares the two.",
    "The checks detect changes relative to those fingerprints. A hash chain alone",
    "does not prove the operator's identity, legal authority, or trusted time.",
    "Recorded times come from the PaperSign server unless a certificate seal reports otherwise.",
    "Email verification establishes mailbox control, not legal identity or company authority.",
    "",
    "If timestamp.json is present, verify.mjs does NOT validate its cryptographic signature.",
    "Cryptographic timestamp validation uses PaperSign's separate Node verifier and a TSA",
    "root certificate obtained independently of this package:",
    "  node --import tsx scripts/verify-evidence-timestamp.ts <this-directory> <trusted-root.pem>",
    "That check validates retained certificate/CRL evidence at the signed timestamp time.",
    "It does not check today's revocation status or provide archival timestamp renewal.",
    "",
    ...(signature
      ? [
          `signature.json is a post-quantum signature (${signature.algorithm}) over the receipt`,
          "fingerprint, made with the operator's key. verify.mjs checks it. It still holds if",
          "RSA and elliptic-curve signatures, such as a PDF seal or a timestamp, are broken.",
          `Signing key id: ${signature.keyId}`,
          "Compare that key id with the one the operator publishes, or have verify.mjs do it:",
          "  node verify.mjs . --receipt <fingerprint> --signing-key-id <published key id>",
          "",
        ]
      : []),
  ];
  for (const record of manifest.records.filter(
    (record) => record.kind === "acceptance",
  )) {
    const consent = record.body.consent as { version: string; text: string };
    const auth = record.body.authentication as {
      method: string;
      email: string;
      verifiedAt?: string;
      checkedAt?: string;
      factor?: string;
    };
    lines.push(
      `Accepted by: ${record.body.statedName}`,
      `Email: ${auth.email}`,
      `Authentication: ${auth.method}`,
      authenticationLine(auth),
      `Accepted at: ${record.createdAt}`,
      `Reviewed revision: ${record.revision}`,
      `Reviewed PDF SHA-256: ${record.body.reviewedPdfSha256}`,
      `Consent ${consent.version}: ${consent.text}`,
      `Acceptance fingerprint: ${record.hash}`,
      "",
    );
  }
  for (const record of manifest.records.filter(
    (record) => record.kind === "decline",
  )) {
    const person = manifest.participants.find(
      (participant) => participant.id === record.actor,
    );
    const auth = record.body.authentication as {
      method: string;
      email: string;
      verifiedAt?: string;
      checkedAt?: string;
      factor?: string;
    };
    const reason =
      typeof record.body.reason === "string" && record.body.reason
        ? `Reason: "${record.body.reason}"`
        : "No reason given.";
    lines.push(
      `Declined to sign: ${person?.name} <${person?.email}> at ${record.createdAt}. ${reason}`,
      `Authentication: ${auth.method}`,
      authenticationLine(auth),
      `Reviewed revision: ${record.revision}`,
      `Reviewed PDF SHA-256: ${record.body.reviewedPdfSha256}`,
      `Decline fingerprint: ${record.hash}`,
      "",
    );
  }
  for (const person of manifest.participants.filter(
    (person) => person.state === "revoked",
  ))
    lines.push(`Did not sign (revoked): ${person.name} <${person.email}>`);
  return lines.map(visibleLine).join("\n") + "\n";
}
