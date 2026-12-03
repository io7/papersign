import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { canonicalJson } from "./evidence-core.js";

/**
 * A post-quantum signature over an evidence manifest's fingerprint.
 *
 * The certificate seal on the PDF and RFC 3161 timestamps use RSA or elliptic
 * curves. This signature uses ML-DSA (FIPS 204) or SLH-DSA (FIPS 205), so a
 * record keeps one signature that still holds if those classical algorithms
 * are broken. It is kept next to the manifest, like a timestamp, so the
 * receipt fingerprint does not change.
 */
export type ManifestSignatureStatement = {
  format: "papersign-manifest-signature-v1";
  documentId: string;
  manifestSha256: string;
  /** Node's key type name, such as ml-dsa-65 or slh-dsa-sha2-128s. */
  algorithm: string;
  /** SHA-256 of the public key (DER SubjectPublicKeyInfo), in hex. */
  keyId: string;
  signedAt: string;
};

export type ManifestSignature = ManifestSignatureStatement & {
  /** The public key, DER SubjectPublicKeyInfo in base64. */
  publicKey: string;
  /** The signature over the canonical JSON of the statement, in base64. */
  signature: string;
};

export type EvidenceSigningKey = {
  privateKey: KeyObject;
  publicKey: KeyObject;
  algorithm: string;
  keyId: string;
  publicKeyDer: Buffer;
};

export const postQuantumSignatureAlgorithm =
  /^(ml-dsa-(44|65|87)|slh-dsa-(sha2|shake)-(128|192|256)[fs])$/;

export const defaultSigningAlgorithm = "ml-dsa-65";

/** Load a PKCS#8 private key and refuse anything that is not ML-DSA or SLH-DSA. */
export function loadEvidenceSigningKey(
  pem: string | Buffer,
): EvidenceSigningKey {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new Error(
      "The evidence signing key is not a readable PKCS#8 private key.",
    );
  }
  const algorithm = privateKey.asymmetricKeyType ?? "";
  if (!postQuantumSignatureAlgorithm.test(algorithm))
    throw new Error(
      `The evidence signing key must be ML-DSA or SLH-DSA, not ${algorithm || "an unknown type"}.`,
    );
  const publicKey = createPublicKey(privateKey);
  const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey,
    publicKey,
    algorithm,
    keyId: createHash("sha256").update(publicKeyDer).digest("hex"),
    publicKeyDer,
  };
}

export function signManifestFingerprint(
  key: EvidenceSigningKey,
  input: { documentId: string; manifestSha256: string; signedAt: Date },
): ManifestSignature {
  if (!/^[a-f0-9]{64}$/.test(input.manifestSha256))
    throw new Error("A manifest fingerprint is a SHA-256 hex digest.");
  const statement: ManifestSignatureStatement = {
    format: "papersign-manifest-signature-v1",
    documentId: input.documentId,
    manifestSha256: input.manifestSha256,
    algorithm: key.algorithm,
    keyId: key.keyId,
    signedAt: input.signedAt.toISOString(),
  };
  const signature = sign(
    null,
    Buffer.from(canonicalJson(statement)),
    key.privateKey,
  );
  return {
    ...statement,
    publicKey: key.publicKeyDer.toString("base64"),
    signature: signature.toString("base64"),
  };
}

/**
 * Check a manifest signature. Self-contained (only `tools`), because the
 * offline verifier ships this function's source.
 */
export function verifyManifestSignatureWithTools(
  tools: {
    createHash: typeof createHash;
    createPublicKey: typeof createPublicKey;
    verify: typeof verify;
    canonicalJson: typeof canonicalJson;
  },
  signed: ManifestSignature,
  expected: { documentId: string; manifestSha256: string },
  expectedKeyId?: string,
) {
  const { createHash, createPublicKey, verify, canonicalJson } = tools;
  if (
    !signed ||
    signed.format !== "papersign-manifest-signature-v1" ||
    typeof signed.publicKey !== "string" ||
    typeof signed.signature !== "string" ||
    typeof signed.signedAt !== "string"
  )
    throw new Error("Unsupported manifest signature.");
  if (
    !/^(ml-dsa-(44|65|87)|slh-dsa-(sha2|shake)-(128|192|256)[fs])$/.test(
      signed.algorithm,
    )
  )
    throw new Error(
      "The manifest signature does not use a post-quantum algorithm.",
    );
  if (
    signed.documentId !== expected.documentId ||
    signed.manifestSha256 !== expected.manifestSha256
  )
    throw new Error("The manifest signature belongs to a different record.");
  const der = Buffer.from(signed.publicKey, "base64");
  if (createHash("sha256").update(der).digest("hex") !== signed.keyId)
    throw new Error("The manifest signature's key id does not match its key.");
  if (
    expectedKeyId !== undefined &&
    (!/^[a-f0-9]{64}$/.test(expectedKeyId) || expectedKeyId !== signed.keyId)
  )
    throw new Error(
      "The manifest signature was made with a different key than the supplied signing key id.",
    );
  let publicKey;
  try {
    publicKey = createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw new Error(
      "This Node.js version cannot read " +
        signed.algorithm +
        " keys. Use a current Node.js 24 or newer release.",
    );
  }
  if (publicKey.asymmetricKeyType !== signed.algorithm)
    throw new Error(
      "The manifest signature's key is not " + signed.algorithm + ".",
    );
  const statement = {
    format: signed.format,
    documentId: signed.documentId,
    manifestSha256: signed.manifestSha256,
    algorithm: signed.algorithm,
    keyId: signed.keyId,
    signedAt: signed.signedAt,
  };
  if (
    !verify(
      null,
      Buffer.from(canonicalJson(statement)),
      publicKey,
      Buffer.from(signed.signature, "base64"),
    )
  )
    throw new Error("The post-quantum manifest signature is not valid.");
  return {
    algorithm: signed.algorithm,
    keyId: signed.keyId,
    signedAt: signed.signedAt,
    keyMatched: expectedKeyId !== undefined,
  };
}

export function verifyManifestSignature(
  signed: ManifestSignature,
  expected: { documentId: string; manifestSha256: string },
  expectedKeyId?: string,
) {
  return verifyManifestSignatureWithTools(
    { createHash, createPublicKey, verify, canonicalJson },
    signed,
    expected,
    expectedKeyId,
  );
}
