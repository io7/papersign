// Create or inspect the post-quantum key for EVIDENCE_SIGNING_KEY.
// Needs no database or configuration.
//   generate <absolute path> [algorithm]   default algorithm: ml-dsa-65
//   show <absolute path>
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  defaultSigningAlgorithm,
  loadEvidenceSigningKey,
  postQuantumSignatureAlgorithm,
} from "../server/evidence-signature-core.js";

const [command, path, algorithm = defaultSigningAlgorithm] =
  process.argv.slice(2);
const usage =
  "Usage: node dist-server/scripts/evidence-signing-key.js generate <absolute path> [ml-dsa-65|ml-dsa-87|slh-dsa-sha2-256s|...]\n" +
  "       node dist-server/scripts/evidence-signing-key.js show <absolute path>";

function describe(pem: string | Buffer) {
  const key = loadEvidenceSigningKey(pem);
  console.log(`Algorithm: ${key.algorithm}`);
  console.log(`Key id: ${key.keyId}`);
  console.log("Public key (publish it with the key id, so others can check):");
  process.stdout.write(
    key.publicKey.export({ format: "pem", type: "spki" }).toString(),
  );
}

try {
  if (!path || !isAbsolute(path) || !["generate", "show"].includes(command))
    throw new Error(usage);
  if (command === "generate") {
    if (!postQuantumSignatureAlgorithm.test(algorithm))
      throw new Error(
        `Choose ML-DSA or SLH-DSA, such as ${defaultSigningAlgorithm}. ${usage}`,
      );
    // Older @types/node lack the post-quantum overloads; Node 24 has the types.
    const { privateKey } = (
      generateKeyPairSync as unknown as (type: string) => {
        privateKey: KeyObject;
      }
    )(algorithm);
    const pem = privateKey.export({ format: "pem", type: "pkcs8" });
    // "wx": never overwrite an existing key; 0600: only the owner reads it.
    try {
      writeFileSync(path, pem, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST")
        throw new Error(
          `${path} already exists. This script never overwrites a signing key.`,
        );
      throw error;
    }
    console.log(`Wrote ${path} (mode 0600). Back it up with the database.`);
    describe(pem);
  } else describe(readFileSync(path));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
