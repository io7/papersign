import { readFile, lstat, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import {
  canonicalJson,
  createReceipt,
  evidenceHash,
  hashEvidenceRecord,
  verifyEvidenceManifest,
} from "./evidence-core.js";
import {
  authenticationLine,
  evidenceReport,
  lineControls,
  visibleLine,
} from "./evidence-report.js";
import {
  verifyManifestSignature,
  verifyManifestSignatureWithTools,
} from "./evidence-signature-core.js";
import type { EvidenceManifest, EvidenceReceipt } from "../shared/evidence.js";

async function verifyDirectoryWithTools(
  tools: {
    readFile: typeof readFile;
    lstat: typeof lstat;
    realpath: typeof realpath;
    resolve: typeof resolve;
    sep: string;
    canonicalJson: typeof canonicalJson;
    createReceipt: typeof createReceipt;
    evidenceHash: typeof evidenceHash;
    evidenceReport: typeof evidenceReport;
    verifyEvidenceManifest: typeof verifyEvidenceManifest;
    verifyManifestSignature: typeof verifyManifestSignature;
  },
  directory: string,
  expectedReceipt?: string,
  expectedAcceptance?: string,
  expectedSigningKeyId?: string,
) {
  const {
    readFile,
    lstat,
    realpath,
    resolve,
    sep,
    canonicalJson,
    createReceipt,
    evidenceHash,
    evidenceReport,
    verifyEvidenceManifest,
    verifyManifestSignature,
  } = tools;
  const root = await realpath(directory);
  const manifest = JSON.parse(
    await readFile(resolve(root, "manifest.json"), "utf8"),
  ) as EvidenceManifest;
  verifyEvidenceManifest(manifest);
  const receipt = JSON.parse(
    await readFile(resolve(root, "receipt.json"), "utf8"),
  ) as EvidenceReceipt;
  if (canonicalJson(receipt) !== canonicalJson(createReceipt(manifest)))
    throw new Error("The receipt does not match this manifest.");
  if (
    expectedReceipt &&
    (!/^[a-f0-9]{64}$/.test(expectedReceipt) ||
      receipt.manifestSha256 !== expectedReceipt)
  )
    throw new Error(
      "This package does not match the independently retained receipt fingerprint.",
    );
  if (
    expectedAcceptance &&
    (!/^[a-f0-9]{64}$/.test(expectedAcceptance) ||
      !manifest.records.some(
        (record) =>
          record.kind === "acceptance" && record.hash === expectedAcceptance,
      ))
  )
    throw new Error(
      "This package does not contain the independently retained acceptance fingerprint.",
    );
  for (const file of manifest.files) {
    const location = await realpath(resolve(root, file.name));
    if (!location.startsWith(root + sep) || !(await lstat(location)).isFile())
      throw new Error("An evidence file is outside the package directory.");
    const bytes = await readFile(location);
    if (bytes.length !== file.size || evidenceHash(bytes) !== file.sha256)
      throw new Error(`Evidence file changed: ${file.name}`);
  }
  const optional = async (name: string) => {
    try {
      return await readFile(resolve(root, name), "utf8");
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  };
  const signatureText = await optional("signature.json");
  if (expectedSigningKeyId !== undefined && signatureText === undefined)
    throw new Error(
      "This package has no post-quantum manifest signature to check against the supplied signing key id.",
    );
  const signature =
    signatureText === undefined
      ? undefined
      : verifyManifestSignature(
          JSON.parse(signatureText),
          {
            documentId: manifest.document.id,
            manifestSha256: receipt.manifestSha256,
          },
          expectedSigningKeyId,
        );
  // People read the report, so it has to say what the manifest says. Packages
  // from before both marks, in the report and in the finalization, have another
  // text; for those the result says that the report was not checked.
  const report = await optional("report.txt");
  const rebuilt = evidenceReport(manifest, receipt, signature);
  const heading = rebuilt.split("\n", 2).join("\n") + "\n";
  const reportChecked =
    manifest.records.at(-1)?.body.verifiableReport === true ||
    Boolean(report?.startsWith(heading));
  if (reportChecked && report !== rebuilt)
    throw new Error(
      "report.txt does not say what manifest.json says. It was changed, or a different PaperSign release made it.",
    );
  return {
    receipt,
    filesVerified: manifest.files.length,
    outcome: manifest.outcome,
    signature,
    reportChecked,
    independentlyMatched: Boolean(expectedReceipt || expectedAcceptance),
    anchorScope: expectedReceipt
      ? "complete-record"
      : expectedAcceptance
        ? "acceptance-only"
        : "none",
  };
}

export function verifyEvidenceDirectory(
  directory: string,
  expectedReceipt?: string,
  expectedAcceptance?: string,
  expectedSigningKeyId?: string,
) {
  return verifyDirectoryWithTools(
    {
      readFile,
      lstat,
      realpath,
      resolve,
      sep,
      canonicalJson,
      createReceipt,
      evidenceHash,
      evidenceReport,
      verifyEvidenceManifest,
      verifyManifestSignature,
    },
    directory,
    expectedReceipt,
    expectedAcceptance,
    expectedSigningKeyId,
  );
}

/** Ship the exact same verifier logic in the package, with only Node built-ins. */
export function offlineVerifierSource() {
  return `#!/usr/bin/env node
import { readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
const evidenceHash = bytes => createHash('sha256').update(bytes).digest('hex');
// tsx preserves function names with this no-op helper during local development.
const __name = (value) => value;
${canonicalJson.toString()}
${hashEvidenceRecord.toString()}
${createReceipt.toString()}
${verifyEvidenceManifest.toString()}
${verifyManifestSignatureWithTools.toString()}
const lineControls = ${lineControls};
${visibleLine.toString()}
${authenticationLine.toString()}
${evidenceReport.toString()}
${verifyDirectoryWithTools.toString()}
const verifyManifestSignature = (signed, expected, keyId) => verifyManifestSignatureWithTools({ createHash, createPublicKey, verify, canonicalJson }, signed, expected, keyId);
const verifyEvidenceDirectory = (directory, receipt, acceptance, signingKeyId) => verifyDirectoryWithTools({ readFile, lstat, realpath, resolve, sep, canonicalJson, createReceipt, evidenceHash, evidenceReport, verifyEvidenceManifest, verifyManifestSignature }, directory, receipt, acceptance, signingKeyId);
const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); if (index < 0) return undefined; if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error('Missing value for ' + name); return args[index + 1]; };
try {
  const result = await verifyEvidenceDirectory(args[0] && !args[0].startsWith('--') ? args[0] : '.', option('--receipt'), option('--acceptance'), option('--signing-key-id'));
  console.log('All ' + result.filesVerified + ' files, consent records and document bindings passed. Outcome: ' + result.outcome + '.');
  console.log(result.reportChecked ? 'report.txt says what the manifest says.' : 'report.txt was not checked: this package is from before PaperSign could compare it. Rely on manifest.json.');
  console.log('Receipt fingerprint: ' + result.receipt.manifestSha256);
  console.log(result.anchorScope === 'complete-record' ? 'The supplied independent receipt fingerprint matches the complete record.' : result.anchorScope === 'acceptance-only' ? 'The supplied acceptance fingerprint matches that acceptance; it does not anchor the later final PDF.' : 'No independent fingerprint supplied. These checks establish internal consistency only, not signer identity, operator authenticity or trusted time.');
  if (result.signature) {
    console.log('Post-quantum manifest signature (' + result.signature.algorithm + ', signed ' + result.signature.signedAt + ') is valid. Signing key id: ' + result.signature.keyId);
    console.log(result.signature.keyMatched ? 'The supplied signing key id matches.' : 'Compare that key id with the one the operator publishes, or pass --signing-key-id <key id>.');
  }
} catch (error) { console.error('Verification FAILED: ' + error.message); process.exitCode = 1; }
`;
}
