import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import {
  loadEvidenceSigningKey,
  signManifestFingerprint,
  verifyManifestSignature,
} from "../server/evidence-signature-core.js";
import {
  canonicalJson,
  createReceipt,
  evidenceHash,
  hashEvidenceRecord,
  verifyEvidenceManifest,
} from "../server/evidence-core.js";
import {
  offlineVerifierSource,
  verifyEvidenceDirectory,
} from "../server/evidence-verifier.js";
import { tarHeader } from "../server/evidence-archive.js";
import { evidenceReport } from "../server/evidence-report.js";
import type { EvidenceManifest, EvidenceRecord } from "../shared/evidence.js";

const execute = promisify(execFile);
let scratch: string;
function fixture() {
  const documentId = randomUUID(),
    actor = randomUUID();
  const bytes: Record<string, Buffer> = {
    "original.pdf": Buffer.from("%PDF-original"),
    "reviews/signer-1.pdf": Buffer.from("%PDF-reviewed-with-prior-signatures"),
    "signatures/signer.png": Buffer.from("signature-png"),
    "final.pdf": Buffer.from("%PDF-final-with-accepted-signature"),
  };
  const files = Object.entries(bytes).map(([name, data]) => ({
    name,
    sha256: evidenceHash(data),
    size: data.length,
  }));
  const records: EvidenceRecord[] = [];
  const add = (
    kind: EvidenceRecord["kind"],
    body: EvidenceRecord["body"],
    names: string[],
  ) => {
    const record = {
      id: randomUUID(),
      documentId,
      actor: kind === "finalization" ? "system:pdf-worker" : actor,
      sequence: records.length + 1,
      kind,
      revision: kind === "finalization" ? 2 : 1,
      createdAt: "2026-10-22T10:00:00.000Z",
      previousHash: records.at(-1)?.hash ?? null,
      body,
      files: files.filter((file) => names.includes(file.name)),
    };
    records.push({ ...record, hash: hashEvidenceRecord(record) });
  };
  add("review", { pdfSha256: files[1].sha256 }, [files[1].name]);
  add(
    "acceptance",
    {
      reviewId: records[0].id,
      reviewedPdfSha256: files[1].sha256,
      statedName: "Test signer",
      consent: {
        version: "2026-10-22.1",
        text: "I have reviewed and agree to this document.",
      },
      authentication: {
        method: "email-one-time-code",
        email: "signer@example.invalid",
        verifiedAt: "2026-10-22T09:59:00.000Z",
      },
      signatureSha256: files[2].sha256,
      fields: { textValues: [{ id: "place", text: "London" }] },
    },
    [files[2].name],
  );
  add(
    "finalization",
    {
      pdfSha256: files[3].sha256,
      acceptanceHashes: [records[1].hash],
      exportId: randomUUID(),
      sealPolicyId: "",
    },
    [files[3].name],
  );
  const manifest: EvidenceManifest = {
    format: "papersign-evidence-v1",
    document: {
      id: documentId,
      name: "Agreement.pdf",
      sourceHash: files[0].sha256,
      ownerId: randomUUID(),
      ownerEmail: "owner@example.invalid",
      status: "completed",
    },
    finalPdf: files[3],
    originalPdf: files[0],
    outcome: "all-signed",
    participants: [
      {
        id: actor,
        name: "Test signer",
        email: "signer@example.invalid",
        order: 1,
        state: "signed",
      },
    ],
    records,
    files,
  };
  return { manifest, bytes };
}
/**
 * The fixture with a second signer who reviewed the PDF and declined, and an
 * owner who then continued without them.
 */
function declineFixture() {
  const data = fixture();
  const { manifest } = data;
  const declinedId = randomUUID();
  const reviewBytes = Buffer.from("%PDF-reviewed-by-second-signer");
  data.bytes["reviews/signer-2.pdf"] = reviewBytes;
  const reviewFile = {
    name: "reviews/signer-2.pdf",
    sha256: evidenceHash(reviewBytes),
    size: reviewBytes.length,
  };
  manifest.files.push(reviewFile);
  const base = {
    documentId: manifest.document.id,
    actor: declinedId,
    revision: 2,
    createdAt: "2026-10-22T11:00:00.000Z",
    previousHash: null,
    hash: "",
  };
  const review: EvidenceRecord = {
    ...base,
    id: randomUUID(),
    sequence: 3,
    kind: "review",
    body: { pdfSha256: reviewFile.sha256 },
    files: [reviewFile],
  };
  const decline: EvidenceRecord = {
    ...base,
    id: randomUUID(),
    sequence: 4,
    kind: "decline",
    body: {
      reviewId: review.id,
      reviewedPdfSha256: reviewFile.sha256,
      authentication: {
        method: "email-one-time-code",
        email: "declined@example.invalid",
        verifiedAt: "2026-10-22T10:59:00.000Z",
      },
      reason: "The rent figure on page 2 is wrong.",
    },
    files: [],
  };
  const finalization = manifest.records.pop()!;
  finalization.sequence = 5;
  manifest.records.push(review, decline, finalization);
  manifest.participants.push({
    id: declinedId,
    name: "Jordan Lee",
    email: "declined@example.invalid",
    order: 2,
    state: "declined",
  });
  manifest.format = "papersign-evidence-v2";
  manifest.outcome = "completed-with-declines";
  rehash(manifest);
  return data;
}
async function directory(data = fixture()) {
  const dir = await mkdtemp(join(scratch, "package-"));
  for (const [name, bytes] of Object.entries(data.bytes)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), bytes);
  }
  await writeFile(join(dir, "manifest.json"), canonicalJson(data.manifest));
  await writeFile(
    join(dir, "receipt.json"),
    canonicalJson(createReceipt(data.manifest)),
  );
  await writeFile(join(dir, "verify.mjs"), offlineVerifierSource());
  return { dir, ...data };
}
function rehash(manifest: EvidenceManifest) {
  let previousHash: string | null = null;
  for (const record of manifest.records) {
    record.previousHash = previousHash;
    if (record.kind === "finalization")
      record.body.acceptanceHashes = manifest.records
        .filter((item) => item.kind === "acceptance")
        .map((item) => item.hash);
    const { hash: _hash, ...content } = record;
    record.hash = hashEvidenceRecord(content);
    previousHash = record.hash;
  }
}
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "papersign-evidence-tests-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("portable signing evidence", () => {
  it("checks the actual original, reviewed PDF, consent, signature and canonical final bytes without a server", async () => {
    const { dir, manifest } = await directory();
    const fingerprint = createReceipt(manifest).manifestSha256;
    const result = await verifyEvidenceDirectory(
      dir,
      fingerprint,
      manifest.records[1].hash,
    );
    expect(result.filesVerified).toBe(4);
    expect(result.independentlyMatched).toBe(true);
    await execute(
      process.execPath,
      [join(dir, "verify.mjs"), dir, "--receipt", fingerprint],
      { env: { ...process.env, NODE_OPTIONS: "" } },
    );
    await expect(
      execute(
        process.execPath,
        [join(dir, "verify.mjs"), dir, "--receipt", "f".repeat(64)],
        { env: { ...process.env, NODE_OPTIONS: "" } },
      ),
    ).rejects.toMatchObject({ code: 1 });
  });
  it.each([
    "original.pdf",
    "reviews/signer-1.pdf",
    "signatures/signer.png",
    "final.pdf",
  ])("rejects changed bytes in %s", async (name) => {
    const { dir } = await directory();
    await writeFile(join(dir, name), "replaced");
    await expect(verifyEvidenceDirectory(dir)).rejects.toThrow(
      "Evidence file changed",
    );
  });
  it("rejects altered consent and reordered/deleted events", () => {
    const consent = fixture().manifest;
    consent.records[1].body.consent = {
      version: "different",
      text: "Something else",
    };
    expect(() => verifyEvidenceManifest(consent)).toThrow("chain was changed");
    const reordered = fixture().manifest;
    reordered.records.reverse();
    expect(() => verifyEvidenceManifest(reordered)).toThrow(
      "chain was changed",
    );
    const deleted = fixture().manifest;
    deleted.records.splice(0, 1);
    expect(() => verifyEvidenceManifest(deleted)).toThrow("chain was changed");
  });
  it("accepts an account authenticator proof with its time, and rejects one without", () => {
    const manifest = fixture().manifest;
    manifest.records[1].body.authentication = {
      method: "account-authenticator",
      factor: "code",
      accountId: randomUUID(),
      email: "signer@example.invalid",
      verifiedAt: "2026-10-22T09:59:00.000Z",
    };
    rehash(manifest);
    expect(() => verifyEvidenceManifest(manifest)).not.toThrow();
    const timeless = fixture().manifest;
    timeless.records[1].body.authentication = {
      method: "account-authenticator",
      factor: "session",
      email: "signer@example.invalid",
    };
    rehash(timeless);
    expect(() => verifyEvidenceManifest(timeless)).toThrow(
      "authentication or signature evidence",
    );
  });
  it("rejects a rehashed acceptance borrowed from another signer or revision", () => {
    const manifest = fixture().manifest;
    manifest.records[1].revision++;
    rehash(manifest);
    expect(() => verifyEvidenceManifest(manifest)).toThrow(
      "signer's reviewed PDF",
    );
  });
  it("rejects a rewritten history against an independently retained fingerprint", async () => {
    const { dir, manifest } = await directory();
    const oldReceipt = createReceipt(manifest).manifestSha256;
    const oldAcceptance = manifest.records[1].hash;
    manifest.records[1].body.statedName = "Changed name";
    rehash(manifest);
    await writeFile(join(dir, "manifest.json"), canonicalJson(manifest));
    await writeFile(
      join(dir, "receipt.json"),
      canonicalJson(createReceipt(manifest)),
    );
    expect((await verifyEvidenceDirectory(dir)).independentlyMatched).toBe(
      false,
    );
    await expect(verifyEvidenceDirectory(dir, oldReceipt)).rejects.toThrow(
      "independently retained receipt",
    );
    await expect(
      verifyEvidenceDirectory(dir, undefined, oldAcceptance),
    ).rejects.toThrow("independently retained acceptance");
  });
  it("does not describe revoked recipients as signed", () => {
    const manifest = fixture().manifest;
    manifest.participants.push({
      id: randomUUID(),
      name: "Not signed",
      email: "revoked@example.invalid",
      order: 2,
      state: "revoked",
    });
    expect(() => verifyEvidenceManifest(manifest)).toThrow("signing outcome");
    manifest.outcome = "completed-with-revocations";
    expect(() => verifyEvidenceManifest(manifest)).not.toThrow();
  });
  it("keeps a decline as evidence, bound to the reviewed PDF, in format v2", async () => {
    const { dir, manifest } = await directory(declineFixture());
    expect(() => verifyEvidenceManifest(manifest)).not.toThrow();
    const result = await verifyEvidenceDirectory(dir);
    expect(result.outcome).toBe("completed-with-declines");
    // The bundled offline verifier reads v2 too.
    await execute(process.execPath, [join(dir, "verify.mjs"), dir], {
      env: { ...process.env, NODE_OPTIONS: "" },
    });
  });
  it("rejects a decline in v1, and v2 without a decline", () => {
    const old = declineFixture().manifest;
    old.format = "papersign-evidence-v1";
    expect(() => verifyEvidenceManifest(old)).toThrow(
      "format does not match its declines",
    );
    const none = fixture().manifest;
    none.format = "papersign-evidence-v2";
    expect(() => verifyEvidenceManifest(none)).toThrow(
      "format does not match its declines",
    );
  });
  it("does not describe a declined signer as signed or revoked", () => {
    for (const outcome of [
      "all-signed",
      "completed-with-revocations",
    ] as const) {
      const manifest = declineFixture().manifest;
      manifest.outcome = outcome;
      expect(() => verifyEvidenceManifest(manifest)).toThrow("signing outcome");
    }
    const cancelled = declineFixture().manifest;
    cancelled.document.status = "cancelled";
    cancelled.outcome = "cancelled";
    expect(() => verifyEvidenceManifest(cancelled)).not.toThrow();
  });
  it("rejects a decline from the wrong mailbox, without a review, or twice", () => {
    const mailbox = declineFixture().manifest;
    (mailbox.records[3].body.authentication as { email: string }).email =
      "someone-else@example.invalid";
    rehash(mailbox);
    expect(() => verifyEvidenceManifest(mailbox)).toThrow(
      "Decline authentication does not match a document participant",
    );
    const unbound = declineFixture().manifest;
    unbound.records[3].body.reviewedPdfSha256 = "0".repeat(64);
    rehash(unbound);
    expect(() => verifyEvidenceManifest(unbound)).toThrow(
      "Decline is not bound to its signer's reviewed PDF",
    );
    const missing = declineFixture().manifest;
    missing.records.splice(3, 1);
    missing.records.forEach((record, index) => (record.sequence = index + 1));
    rehash(missing);
    expect(() => verifyEvidenceManifest(missing)).toThrow(
      "Participant completion does not match",
    );
    const accepted = declineFixture().manifest;
    accepted.participants[1].state = "signed";
    expect(() => verifyEvidenceManifest(accepted)).toThrow();
  });
  it("rejects an acceptance-free package and path traversal", () => {
    const manifest = fixture().manifest;
    manifest.files[0].name = "../original.pdf";
    expect(() => verifyEvidenceManifest(manifest)).toThrow(
      "Invalid evidence file",
    );
    const empty = fixture().manifest;
    empty.records = [];
    expect(() => verifyEvidenceManifest(empty)).toThrow("empty evidence");
  });
  it("preserves cancellation distinctly from a successful signing workflow", () => {
    const manifest = fixture().manifest;
    manifest.document.status = "cancelled";
    expect(() => verifyEvidenceManifest(manifest)).toThrow("signing outcome");
    manifest.outcome = "cancelled";
    expect(() => verifyEvidenceManifest(manifest)).not.toThrow();
  });
  it("writes archives that standard tar reads safely and without dependencies", async () => {
    const { manifest } = fixture();
    const bytes = Buffer.from(canonicalJson(manifest));
    const tar = join(scratch, "portable.tar");
    await writeFile(
      tar,
      Buffer.concat([
        tarHeader("manifest.json", bytes.length),
        bytes,
        Buffer.alloc((512 - (bytes.length % 512)) % 512),
        Buffer.alloc(1024),
      ]),
    );
    const extracted = await execute("tar", ["-xOf", tar, "manifest.json"]);
    expect(extracted.stdout).toBe(bytes.toString());
    expect(() => tarHeader("../unsafe", 1)).toThrow("Invalid archive member");
    expect((await readFile(tar)).length % 512).toBe(0);
  });
});

describe("report.txt says what the manifest says", () => {
  /** A package as PaperSign makes it now, for a record completed now or earlier. */
  async function reported(data = fixture(), completedNow = true) {
    if (completedNow) {
      data.manifest.records.at(-1)!.body.verifiableReport = true;
      rehash(data.manifest);
    }
    const pack = await directory(data);
    const report = evidenceReport(pack.manifest, createReceipt(pack.manifest));
    await writeFile(join(pack.dir, "report.txt"), report);
    return { ...pack, report };
  }
  const offline = (dir: string) =>
    execute(process.execPath, [join(dir, "verify.mjs"), dir], {
      env: { ...process.env, NODE_OPTIONS: "" },
    });

  it("rebuilds the report offline and compares it", async () => {
    for (const data of [fixture(), declineFixture()]) {
      const { dir } = await reported(data);
      expect((await verifyEvidenceDirectory(dir)).reportChecked).toBe(true);
      expect((await offline(dir)).stdout).toContain(
        "report.txt says what the manifest says.",
      );
    }
  });
  it.each([true, false])(
    "rejects a changed report (record completed with this release: %s)",
    async (completedNow) => {
      const { dir, report } = await reported(fixture(), completedNow);
      await writeFile(
        join(dir, "report.txt"),
        report.replace("Accepted by: Test signer", "Accepted by: Someone else"),
      );
      await expect(verifyEvidenceDirectory(dir)).rejects.toThrow(
        "report.txt does not say what manifest.json says",
      );
      await expect(offline(dir)).rejects.toMatchObject({ code: 1 });
    },
  );
  it("does not let a changed report pass as one from an earlier release", async () => {
    const { dir, report } = await reported();
    for (const older of [
      report.replace("Report format: papersign-report-v1\n", ""),
      "",
    ]) {
      await writeFile(join(dir, "report.txt"), older);
      await expect(verifyEvidenceDirectory(dir)).rejects.toThrow("report.txt");
    }
    await rm(join(dir, "report.txt"));
    await expect(verifyEvidenceDirectory(dir)).rejects.toThrow("report.txt");
  });
  it("still verifies a package from an earlier release, and says what it did not check", async () => {
    const { dir } = await directory();
    await writeFile(
      join(dir, "report.txt"),
      "PaperSign signing record\n\nAgreement.pdf\nWording of an earlier release\n",
    );
    expect((await verifyEvidenceDirectory(dir)).reportChecked).toBe(false);
    expect((await offline(dir)).stdout).toContain("report.txt was not checked");
  });
  it("shows line breaks in older records instead of following them", async () => {
    const data = declineFixture();
    const breaks = [
      "\n",
      "\r",
      "\u0085",
      "\u2028",
      "\u2029",
      "\u000b",
      "\u202e",
    ];
    data.manifest.participants[1].name = `Jordan${breaks.join("")}Lee`;
    data.manifest.records[1].body.statedName =
      "Test signer\nEmail: other@example.invalid";
    data.manifest.records[3].body.reason = `No\"\n\nAccepted by: Jordan Lee`;
    data.manifest.document.name = "Agreement\u2028Outcome: all-signed.pdf";
    rehash(data.manifest);
    const { dir, report } = await reported(data);
    const lines = report.split(/[\r\n\u0085\u2028\u2029\u000b\u202e]/);
    expect(lines.filter((line) => line.startsWith("Accepted by:"))).toEqual([
      "Accepted by: Test signer\\u000aEmail: other@example.invalid",
    ]);
    expect(lines.filter((line) => line.startsWith("Email:"))).toEqual([
      "Email: signer@example.invalid",
    ]);
    expect(lines.filter((line) => line.startsWith("Outcome:"))).toEqual([
      "Outcome: completed-with-declines",
    ]);
    expect(report).toContain(
      "Declined to sign: Jordan\\u000a\\u000d\\u0085\\u2028\\u2029\\u000b\\u202eLee <",
    );
    expect((await verifyEvidenceDirectory(dir)).reportChecked).toBe(true);
    expect((await offline(dir)).stdout).toContain("report.txt says");
  });
});

function pqKey(algorithm = "ml-dsa-65") {
  const { privateKey } = (
    generateKeyPairSync as unknown as (type: string) => {
      privateKey: KeyObject;
    }
  )(algorithm);
  return loadEvidenceSigningKey(
    privateKey.export({ format: "pem", type: "pkcs8" }),
  );
}
async function signedDirectory(algorithm?: string) {
  const data = await directory();
  const key = pqKey(algorithm);
  const fingerprint = createReceipt(data.manifest).manifestSha256;
  const signature = signManifestFingerprint(key, {
    documentId: data.manifest.document.id,
    manifestSha256: fingerprint,
    signedAt: new Date("2026-12-03T09:00:00.000Z"),
  });
  await writeFile(join(data.dir, "signature.json"), canonicalJson(signature));
  return { ...data, key, fingerprint, signature };
}

describe("post-quantum manifest signature", () => {
  it("signs the receipt fingerprint with ML-DSA and verify.mjs checks it offline", async () => {
    const { dir, key, fingerprint } = await signedDirectory();
    const result = await verifyEvidenceDirectory(
      dir,
      fingerprint,
      undefined,
      key.keyId,
    );
    expect(result.signature).toMatchObject({
      algorithm: "ml-dsa-65",
      keyId: key.keyId,
      keyMatched: true,
    });
    const offline = await execute(
      process.execPath,
      [
        join(dir, "verify.mjs"),
        dir,
        "--receipt",
        fingerprint,
        "--signing-key-id",
        key.keyId,
      ],
      { env: { ...process.env, NODE_OPTIONS: "" } },
    );
    expect(offline.stdout).toContain(
      "Post-quantum manifest signature (ml-dsa-65",
    );
    expect(offline.stdout).toContain("The supplied signing key id matches.");
    await expect(
      execute(
        process.execPath,
        [join(dir, "verify.mjs"), dir, "--signing-key-id", "0".repeat(64)],
        { env: { ...process.env, NODE_OPTIONS: "" } },
      ),
    ).rejects.toMatchObject({ code: 1 });
  });
  it("accepts SLH-DSA keys too", async () => {
    const { dir, key } = await signedDirectory("slh-dsa-sha2-128f");
    expect((await verifyEvidenceDirectory(dir)).signature).toMatchObject({
      algorithm: "slh-dsa-sha2-128f",
      keyId: key.keyId,
      keyMatched: false,
    });
  });
  it("refuses RSA, elliptic-curve and Ed25519 signing keys", () => {
    for (const [type, options] of [
      ["rsa", { modulusLength: 2048 }],
      ["ec", { namedCurve: "P-256" }],
      ["ed25519", {}],
    ] as const) {
      const { privateKey } = generateKeyPairSync(
        type as "rsa",
        options as { modulusLength: number },
      );
      expect(() =>
        loadEvidenceSigningKey(
          privateKey.export({ format: "pem", type: "pkcs8" }),
        ),
      ).toThrow("must be ML-DSA or SLH-DSA");
    }
    expect(() => loadEvidenceSigningKey("not a key")).toThrow("PKCS#8");
  });
  it("rejects a changed signature, another record's signature and a swapped key", async () => {
    const { dir, signature, key, fingerprint, manifest } =
      await signedDirectory();
    const expected = {
      documentId: manifest.document.id,
      manifestSha256: fingerprint,
    };
    const flipped = Buffer.from(signature.signature, "base64");
    flipped[10] ^= 1;
    expect(() =>
      verifyManifestSignature(
        { ...signature, signature: flipped.toString("base64") },
        expected,
      ),
    ).toThrow("not valid");
    const otherRecord = signManifestFingerprint(key, {
      documentId: manifest.document.id,
      manifestSha256: "b".repeat(64),
      signedAt: new Date(),
    });
    await writeFile(join(dir, "signature.json"), canonicalJson(otherRecord));
    await expect(verifyEvidenceDirectory(dir)).rejects.toThrow(
      "different record",
    );
    const other = pqKey();
    expect(() =>
      verifyManifestSignature(
        { ...signature, publicKey: other.publicKeyDer.toString("base64") },
        expected,
      ),
    ).toThrow("key id does not match");
    expect(() =>
      verifyManifestSignature(
        {
          ...signature,
          publicKey: other.publicKeyDer.toString("base64"),
          keyId: other.keyId,
        },
        expected,
      ),
    ).toThrow("not valid");
    expect(() =>
      verifyManifestSignature({ ...signature, algorithm: "ed25519" }, expected),
    ).toThrow("post-quantum algorithm");
  });
  it("fails when a signing key id is supplied but the package has no signature", async () => {
    const { dir } = await directory();
    await expect(
      verifyEvidenceDirectory(dir, undefined, undefined, "a".repeat(64)),
    ).rejects.toThrow("no post-quantum manifest signature");
  });
});
