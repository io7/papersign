import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  onTestFinished,
} from "vitest";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
const mailbox = vi.hoisted(() => ({
  enabled: true,
  fail: false,
  messages: [] as { to: string; subject: string; text: string }[],
}));
vi.mock("../server/mail.js", () => ({
  mailConfigured: () => mailbox.enabled,
  sendSecurityMail: async (message: {
    to: string;
    subject: string;
    text: string;
  }) => {
    if (mailbox.fail) throw new Error("Synthetic SMTP failure");
    mailbox.messages.push(message);
  },
}));
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { db, pool } from "../server/db.js";
import {
  audit,
  documents,
  evidenceRecords,
  exportsTable,
  invitations,
  signatures,
  signerVerifications,
  session,
  user,
} from "../server/schema.js";
import { removeFile, seal, sha256, storeFile } from "../server/storage.js";
import { renderPdf } from "../server/pdf.js";
import { recordFinalization } from "../server/evidence.js";
import { SIGNING_CONSENT } from "../shared/signing-consent.js";
import { samplePdf, signaturePng } from "./fixtures.js";
let app: FastifyInstance, png: string;
const ownedUsers: string[] = [],
  ownedDocuments: string[] = [],
  files = new Set<string>();
let browserIndex = 0;
class Browser {
  cookies = new Map<string, string>();
  ip = `127.51.0.${++browserIndex}`;
  get cookie() {
    return [...this.cookies]
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
  async request(path: string, body?: unknown) {
    const response = await app.inject({
      method: body === undefined ? "GET" : "POST",
      url: `/api${path}`,
      remoteAddress: this.ip,
      headers: {
        Origin: config.APP_URL,
        "X-PaperSign": "1",
        Cookie: this.cookie,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    for (const cookie of response.cookies)
      this.cookies.set(cookie.name, cookie.value);
    return response;
  }
}
async function fixture(address?: string) {
  const userId = randomUUID(),
    documentId = randomUUID(),
    invitationId = randomUUID(),
    token = randomBytes(32).toString("base64url"),
    email = address ?? `${invitationId}@example.test`;
  const bytes = await samplePdf(),
    source = await storeFile(bytes, "pdf");
  files.add(source);
  ownedUsers.push(userId);
  ownedDocuments.push(documentId);
  await db.insert(user).values({
    id: userId,
    name: "OTP fixture owner",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  await db.insert(documents).values({
    id: documentId,
    userId,
    name: "Synthetic verification agreement.pdf",
    byteSize: bytes.length,
    fileKey: source,
    previewKey: source,
    sourceHash: sha256(bytes),
    pages: [{ width: 612, height: 792, rotation: 0 }],
    status: "awaiting",
    revision: 2,
  });
  await db.insert(invitations).values({
    id: invitationId,
    documentId,
    name: "Invited signer",
    email,
    signingOrder: 1,
    tokenHash: sha256(token),
    sealedToken: seal(token),
    field: {
      id: randomUUID(),
      pageIndex: 0,
      x: 0.1,
      y: 0.7,
      width: 0.3,
      height: 0.1,
    },
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return { userId, documentId, invitationId, token, email, revision: 2 };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function latestCode(f: Fixture) {
  return mailbox.messages
    .findLast((mail) => mail.to === f.email)!
    .text.match(/code is: (\d{6})/)![1];
}
async function verify(browser: Browser, f: Fixture, purpose = "") {
  const base = `/sign/${f.token}${purpose}/verification`;
  const sent = await browser.request(`${base}/send`, { revision: f.revision });
  expect(sent.statusCode, sent.body).toBe(200);
  const confirmed = await browser.request(`${base}/confirm`, {
    revision: f.revision,
    code: latestCode(f),
  });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
}
async function reviewed(browser: Browser, f: Fixture) {
  const pdf = await browser.request(
    `/sign/${f.token}/pdf?revision=${f.revision}`,
  );
  expect(pdf.statusCode, pdf.body).toBe(200);
  expect(pdf.headers["x-papersign-review-sha256"]).toBe(sha256(pdf.rawPayload));
  return String(pdf.headers["x-papersign-review"]);
}
function totp(uri: string) {
  const encoded = new URL(uri).searchParams.get("secret")!;
  let bits = "";
  for (const char of encoded.replace(/=+$/, ""))
    bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
      .indexOf(char.toUpperCase())
      .toString(2)
      .padStart(5, "0");
  const key = Buffer.from(
    bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hash = createHmac("sha1", key).update(counter).digest();
  const offset = hash.at(-1)! & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(
    6,
    "0",
  );
}
/** A PaperSign account for the invited address, signed in, with an authenticator unless told otherwise. */
async function signerAccount(email: string, enroll = true) {
  const browser = new Browser(),
    password = `Signer-account-${randomUUID()}!`;
  const created = await browser.request("/auth/sign-up/email", {
    name: "Invited signer",
    email,
    password,
  });
  expect(created.statusCode, created.body).toBe(200);
  const record = await db.query.user.findFirst({
    where: eq(user.email, email),
  });
  ownedUsers.push(record!.id);
  await db
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, record!.id));
  const signedIn = await browser.request("/auth/sign-in/email", {
    email,
    password,
  });
  expect(signedIn.statusCode, signedIn.body).toBe(200);
  if (!enroll) return { browser, id: record!.id, uri: "" };
  const setup = await browser.request("/auth/two-factor/enable", {
    password,
    method: "totp",
  });
  expect(setup.statusCode, setup.body).toBe(200);
  const uri = setup.json().totpURI as string;
  const confirmed = await browser.request("/auth/two-factor/verify-totp", {
    code: totp(uri),
  });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
  return { browser, id: record!.id, uri };
}
async function signedAuthentication(f: Fixture) {
  const [record] = await db
    .select()
    .from(evidenceRecords)
    .where(
      and(
        eq(evidenceRecords.documentId, f.documentId),
        eq(evidenceRecords.kind, "acceptance"),
      ),
    );
  return record.body.authentication as Record<string, unknown>;
}
function acceptance(f: Fixture, reviewId = randomUUID()) {
  return {
    name: "Invited signer",
    consent: true,
    consentVersion: SIGNING_CONSENT.version,
    reviewId,
    revision: f.revision,
    png,
  };
}
beforeAll(async () => {
  const url = new URL(config.DATABASE_URL);
  if (url.hostname !== "127.0.0.1" || url.port !== "54376")
    throw new Error(
      "Signer verification tests require isolated PostgreSQL on 127.0.0.1:54376.",
    );
  app = await buildApp();
  png = `data:image/png;base64,${(await signaturePng()).toString("base64")}`;
});
afterAll(async () => {
  if (ownedDocuments.length) {
    const evidence = await db
      .select()
      .from(evidenceRecords)
      .where(inArray(evidenceRecords.documentId, ownedDocuments));
    for (const row of evidence)
      for (const file of row.files) files.add(file.fileKey);
    const requests = await db
      .select()
      .from(invitations)
      .where(inArray(invitations.documentId, ownedDocuments));
    for (const row of requests) if (row.imageKey) files.add(row.imageKey);
    const exports = await db
      .select()
      .from(exportsTable)
      .where(inArray(exportsTable.documentId, ownedDocuments));
    for (const row of exports) if (row.fileKey) files.add(row.fileKey);
    await db.delete(audit).where(inArray(audit.documentId, ownedDocuments));
    await db
      .delete(evidenceRecords)
      .where(inArray(evidenceRecords.documentId, ownedDocuments));
    await db
      .delete(exportsTable)
      .where(inArray(exportsTable.documentId, ownedDocuments));
    await db
      .delete(signerVerifications)
      .where(inArray(signerVerifications.documentId, ownedDocuments));
    await db
      .delete(invitations)
      .where(inArray(invitations.documentId, ownedDocuments));
    await db.delete(documents).where(inArray(documents.id, ownedDocuments));
    const saved = await db
      .delete(signatures)
      .where(inArray(signatures.userId, ownedUsers))
      .returning({ fileKey: signatures.fileKey });
    for (const row of saved) files.add(row.fileKey);
    await db.delete(user).where(inArray(user.id, ownedUsers));
  }
  for (const file of files) await removeFile(file);
  await app?.close();
  await pool.end();
});
describe("Recipient mailbox proof and immutable acceptance", () => {
  it("reports legacy completed documents without preserved records honestly after mailbox verification", async () => {
    const f = await fixture(),
      browser = new Browser();
    await db
      .update(invitations)
      .set({
        state: "signed",
        signedAt: new Date(),
        expiresAt: new Date(Date.now() - 1000),
      })
      .where(eq(invitations.id, f.invitationId));
    await db
      .update(documents)
      .set({ status: "completed" })
      .where(eq(documents.id, f.documentId));
    await verify(browser, f, "/record");
    const record = await browser.request(`/sign/${f.token}/record`);
    expect(record.statusCode).toBe(200);
    expect(record.json().state).toBe("unavailable");
    const [document] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, f.documentId));
    await db.insert(exportsTable).values({
      id: randomUUID(),
      documentId: f.documentId,
      revision: f.revision,
      rasterize: false,
      canonical: true,
      evidenceComplete: false,
      originalKey: document.fileKey,
      fileKey: document.fileKey,
      sha256: document.sourceHash,
      layers: [],
      state: "ready",
    });
    const limited = await browser.request(`/sign/${f.token}/record`);
    expect(limited.statusCode, limited.body).toBe(200);
    expect(limited.json()).toMatchObject({
      state: "ready",
      evidenceComplete: false,
      outcome: "all-signed",
    });
    expect(limited.json()).not.toHaveProperty("receipt");
    expect(limited.json()).not.toHaveProperty("timestamp");
    expect(
      (await browser.request(`/sign/${f.token}/record/pdf`)).statusCode,
    ).toBe(200);
    expect(
      (await browser.request(`/sign/${f.token}/record/receipt`)).statusCode,
    ).toBe(409);
    expect(
      (await browser.request(`/sign/${f.token}/record/evidence`)).statusCode,
    ).toBe(409);
  });
  it("rejects bearer-only PDFs and signatures, and never returns the emailed code", async () => {
    const f = await fixture(),
      browser = new Browser();
    expect(
      (await browser.request(`/sign/${f.token}/pdf?revision=2`)).statusCode,
    ).toBe(403);
    expect(
      (await browser.request(`/sign/${f.token}`, acceptance(f))).statusCode,
    ).toBe(403);
    const sent = await browser.request(`/sign/${f.token}/verification/send`, {
      revision: 2,
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.body).not.toContain(latestCode(f));
    expect(sent.headers["set-cookie"]).toContain("HttpOnly");
    expect(sent.headers["set-cookie"]).toContain("SameSite=Strict");
    const [challenge] = await db
      .select()
      .from(signerVerifications)
      .where(eq(signerVerifications.invitationId, f.invitationId));
    expect(challenge.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(challenge.codeHash).not.toBe(sha256(latestCode(f)));
    expect(mailbox.messages.at(-1)!.to).toBe(f.email);
    const forwarded = new Browser();
    expect(
      (
        await forwarded.request(`/sign/${f.token}/verification/confirm`, {
          revision: 2,
          code: latestCode(f),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await forwarded.request(`/sign/${f.token}`, acceptance(f))).statusCode,
    ).toBe(403);
  });
  it("consumes codes, expires them, limits guesses, and preserves failed-attempt counters", async () => {
    const f = await fixture(),
      browser = new Browser();
    await browser.request(`/sign/${f.token}/verification/send`, {
      revision: 2,
    });
    const actual = latestCode(f),
      wrong = actual === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++)
      expect(
        (
          await browser.request(`/sign/${f.token}/verification/confirm`, {
            revision: 2,
            code: wrong,
          })
        ).statusCode,
      ).toBe(400);
    expect(
      (
        await browser.request(`/sign/${f.token}/verification/confirm`, {
          revision: 2,
          code: actual,
        })
      ).statusCode,
    ).toBe(400);
    const [locked] = await db
      .select()
      .from(signerVerifications)
      .where(eq(signerVerifications.invitationId, f.invitationId));
    expect(locked.attempts).toBe(5);
    expect(locked.consumedAt).not.toBeNull();
    expect(locked.codeHash).toBeNull();
    const expiring = await fixture(),
      other = new Browser();
    await other.request(`/sign/${expiring.token}/verification/send`, {
      revision: 2,
    });
    await db
      .update(signerVerifications)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(signerVerifications.invitationId, expiring.invitationId));
    expect(
      (
        await other.request(`/sign/${expiring.token}/verification/confirm`, {
          revision: 2,
          code: latestCode(expiring),
        })
      ).statusCode,
    ).toBe(400);
  });
  it("fails closed without configured or successful mail and rate-limits resends across browsers", async () => {
    const f = await fixture(),
      browser = new Browser();
    mailbox.enabled = false;
    expect(
      (
        await browser.request(`/sign/${f.token}/verification/send`, {
          revision: 2,
        })
      ).statusCode,
    ).toBe(503);
    mailbox.enabled = true;
    mailbox.fail = true;
    const failure = await browser.request(
      `/sign/${f.token}/verification/send`,
      { revision: 2 },
    );
    mailbox.fail = false;
    expect(failure.statusCode).toBe(503);
    expect(failure.cookies).toHaveLength(0);
    expect(
      (
        await new Browser().request(`/sign/${f.token}/verification/send`, {
          revision: 2,
        })
      ).statusCode,
    ).toBe(429);
    expect(
      (await browser.request(`/sign/${f.token}`, acceptance(f))).statusCode,
    ).toBe(403);
  });
  it("binds verified grants and reviews to the document revision and invitation", async () => {
    const f = await fixture(),
      browser = new Browser();
    await verify(browser, f);
    expect(
      (
        await browser.request(`/sign/${f.token}/verification/confirm`, {
          revision: 2,
          code: latestCode(f),
        })
      ).statusCode,
    ).toBe(400);
    const reviewId = await reviewed(browser, f);
    const foreign = await fixture();
    expect(
      (await browser.request(`/sign/${foreign.token}`, acceptance(f, reviewId)))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await browser.request(`/sign/${f.token}`, {
          ...acceptance(f, reviewId),
          consentVersion: "old-consent",
        })
      ).statusCode,
    ).toBe(400);
    await db
      .update(documents)
      .set({ revision: 3 })
      .where(eq(documents.id, f.documentId));
    expect(
      (await browser.request(`/sign/${f.token}/pdf?revision=2`)).statusCode,
    ).toBe(409);
    expect(
      (await browser.request(`/sign/${f.token}/pdf?revision=3`)).statusCode,
    ).toBe(403);
    expect(
      (
        await browser.request(`/sign/${f.token}`, {
          ...acceptance(f, reviewId),
          revision: 3,
        })
      ).statusCode,
    ).toBe(403);
  });
  it("accepts only once, retains exact consent, and requires separate mailbox proof for records after expiry", async () => {
    const f = await fixture(),
      browser = new Browser();
    await verify(browser, f);
    const reviewId = await reviewed(browser, f);
    const attempts = await Promise.all([
      browser.request(`/sign/${f.token}`, acceptance(f, reviewId)),
      browser.request(`/sign/${f.token}`, acceptance(f, reviewId)),
    ]);
    expect(attempts.map((result) => result.statusCode).sort()).toEqual([
      200, 409,
    ]);
    const accepted = attempts
      .find((result) => result.statusCode === 200)!
      .json();
    expect(accepted.acceptanceReceiptHash).toMatch(/^[a-f0-9]{64}$/);
    const records = await db
      .select()
      .from(evidenceRecords)
      .where(eq(evidenceRecords.documentId, f.documentId));
    expect(
      records.filter((record) => record.kind === "acceptance"),
    ).toHaveLength(1);
    expect(
      records.find((record) => record.kind === "acceptance")!.body.consent,
    ).toEqual(SIGNING_CONSENT);
    const [proof] = await db
      .select()
      .from(signerVerifications)
      .where(eq(signerVerifications.invitationId, f.invitationId));
    expect(proof.consumedAt).not.toBeNull();
    await db
      .update(invitations)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(invitations.id, f.invitationId));
    expect((await browser.request(`/sign/${f.token}`)).statusCode).toBe(200);
    expect((await browser.request(`/sign/${f.token}/record`)).statusCode).toBe(
      403,
    );
    f.revision = 3;
    await verify(browser, f, "/record");
    expect(
      (await browser.request(`/sign/${f.token}/record`)).json().state,
    ).toBe("preparing");
    const [canonical] = await db
      .select()
      .from(exportsTable)
      .where(
        and(
          eq(exportsTable.documentId, f.documentId),
          eq(exportsTable.canonical, true),
        ),
      );
    const final = await renderPdf(
        canonical.originalKey,
        canonical.layers,
        false,
      ),
      fileKey = await storeFile(final, "pdf");
    files.add(fileKey);
    await db.transaction(async (tx) => {
      await recordFinalization(tx, canonical, { fileKey, bytes: final });
      await tx
        .update(exportsTable)
        .set({ state: "ready", fileKey, sha256: sha256(final) })
        .where(eq(exportsTable.id, canonical.id));
    });
    const completion = await browser.request(`/sign/${f.token}/record`);
    expect(completion.json().state).toBe("ready");
    expect(completion.json().outcome).toBe("all-signed");
    expect(
      (await browser.request(`/sign/${f.token}/record/pdf`)).rawPayload,
    ).toEqual(final);
    expect(
      (await browser.request(`/sign/${f.token}/record/receipt`)).json()
        .finalPdfSha256,
    ).toBe(sha256(final));
    const bundle = await browser.request(`/sign/${f.token}/record/evidence`);
    expect(bundle.statusCode, bundle.body.slice(0, 100)).toBe(200);
    expect(bundle.rawPayload.includes(Buffer.from("verify.mjs"))).toBe(true);
    expect(
      (await new Browser().request(`/sign/${f.token}/record/pdf`)).statusCode,
    ).toBe(403);
    expect(
      (await browser.request(`/sign/${f.token}`, acceptance(f, reviewId)))
        .statusCode,
    ).toBe(404);
  });
});
describe("Names and reasons stay on one line", () => {
  it("joins the lines of a recipient's name", async () => {
    const f = await fixture();
    await db
      .update(documents)
      .set({ status: "draft" })
      .where(eq(documents.id, f.documentId));
    await db.delete(invitations).where(eq(invitations.id, f.invitationId));
    const sessionOwner = await signerAccount(f.email, false);
    await db
      .update(documents)
      .set({ userId: sessionOwner.id })
      .where(eq(documents.id, f.documentId));
    const created = await sessionOwner.browser.request(
      `/documents/${f.documentId}/invitations`,
      {
        revision: f.revision,
        termsLocked: true,
        recipients: [
          {
            name: "Ada Example\n\nAccepted by: Nobody",
            email: `${randomUUID()}@example.test`,
            field: {
              id: randomUUID(),
              pageIndex: 0,
              x: 0.1,
              y: 0.5,
              width: 0.3,
              height: 0.1,
            },
          },
        ],
      },
    );
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()[0].name).toBe("Ada Example Accepted by: Nobody");
  });

  it("joins the lines of a signer's name and of a decline reason", async () => {
    const signing = await fixture(),
      browser = new Browser();
    await verify(browser, signing);
    const signed = await browser.request(`/sign/${signing.token}`, {
      ...acceptance(signing, await reviewed(browser, signing)),
      name: "Invited signer\nAccepted by: Nobody",
    });
    expect(signed.statusCode, signed.body).toBe(200);
    const declining = await fixture();
    await verify(browser, declining);
    const declined = await browser.request(`/sign/${declining.token}/decline`, {
      reviewId: await reviewed(browser, declining),
      revision: declining.revision,
      reason: "Wrong rent.\r\nSee page 2.\u2028Accepted by: Nobody",
    });
    expect(declined.statusCode, declined.body).toBe(200);
    const rows = await db
      .select()
      .from(invitations)
      .where(
        inArray(invitations.id, [signing.invitationId, declining.invitationId]),
      );
    expect(rows.find((row) => row.state === "signed")!.signedName).toBe(
      "Invited signer Accepted by: Nobody",
    );
    const reason = "Wrong rent. See page 2. Accepted by: Nobody";
    expect(rows.find((row) => row.state === "declined")!.declineReason).toBe(
      reason,
    );
    const [record] = await db
      .select()
      .from(evidenceRecords)
      .where(
        and(
          eq(evidenceRecords.documentId, declining.documentId),
          eq(evidenceRecords.kind, "decline"),
        ),
      );
    expect(record.body.reason).toBe(reason);
  });
});
describe("Email codes are limited per mailbox, over all requests sent to it", () => {
  const send = (f: Fixture, browser = new Browser()) =>
    browser.request(`/sign/${f.token}/verification/send`, {
      revision: f.revision,
    });
  const confirm = (f: Fixture, browser: Browser, code: string) =>
    browser.request(`/sign/${f.token}/verification/confirm`, {
      revision: f.revision,
      code,
    });
  const wrongCode = (f: Fixture) =>
    latestCode(f) === "000000" ? "000001" : "000000";
  /** Codes that were sent earlier for this request, without any guesses. */
  async function sentEarlier(f: Fixture, count: number, minutesAgo: number) {
    const sentAt = new Date(Date.now() - minutesAgo * 60_000);
    await db.insert(signerVerifications).values(
      Array.from({ length: count }, () => ({
        id: randomUUID(),
        invitationId: f.invitationId,
        documentId: f.documentId,
        purpose: "sign",
        revision: f.revision,
        email: f.email,
        secretHash: "0".repeat(64),
        sentAt,
        deliveredAt: sentAt,
        expiresAt: sentAt,
      })),
    );
  }

  it("stops guessing after ten wrong codes in an hour, however the address is written", async () => {
    const name = randomUUID();
    const requests = [
      await fixture(`${name}@example.test`),
      await fixture(`${name.toUpperCase()}@example.test`),
      await fixture(`${name}+contracts@example.test`),
    ];
    const browsers = requests.map(() => new Browser());
    for (const [index, f] of requests.entries())
      expect((await send(f, browsers[index])).statusCode).toBe(200);
    for (const index of [0, 1])
      for (let guess = 0; guess < 5; guess++)
        expect(
          (
            await confirm(
              requests[index],
              browsers[index],
              wrongCode(requests[index]),
            )
          ).statusCode,
        ).toBe(400);
    // Even the right code waits now, and a new one would not help.
    const blocked = await confirm(
      requests[2],
      browsers[2],
      latestCode(requests[2]),
    );
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toContain("Too many wrong codes");
    const another = await fixture(`${name}@example.test`);
    expect((await send(another)).statusCode).toBe(429);
    // Other mailboxes are not affected, and this one opens again.
    expect((await send(await fixture())).statusCode).toBe(200);
    await db
      .update(signerVerifications)
      .set({ sentAt: new Date(Date.now() - 61 * 60_000) })
      .where(
        inArray(
          signerVerifications.invitationId,
          requests.slice(0, 2).map((f) => f.invitationId),
        ),
      );
    expect(
      (await confirm(requests[2], browsers[2], latestCode(requests[2])))
        .statusCode,
    ).toBe(200);
  });

  it("counts guesses made in parallel on different documents one after another", async () => {
    const email = `${randomUUID()}@example.test`;
    const requests = await Promise.all(
      Array.from({ length: 4 }, () => fixture(email)),
    );
    const browsers = requests.map(() => new Browser());
    const codes: string[] = [];
    for (const [index, f] of requests.entries()) {
      expect((await send(f, browsers[index])).statusCode).toBe(200);
      codes.push(wrongCode(f));
    }
    const answers = await Promise.all(
      requests.flatMap((f, index) =>
        Array.from({ length: 4 }, () =>
          confirm(f, browsers[index], codes[index]),
        ),
      ),
    );
    const statuses = answers.map((answer) => answer.statusCode);
    expect(statuses.filter((status) => status === 400)).toHaveLength(10);
    expect(statuses.filter((status) => status === 429)).toHaveLength(6);
  });

  it("sends at most 20 codes an hour and 60 a day to one mailbox", async () => {
    const email = `${randomUUID()}@example.test`;
    const earlier = await fixture(email);
    // A stack of documents in one day does not reach the limit.
    await sentEarlier(earlier, 40, 5 * 60);
    await sentEarlier(earlier, 18, 30);
    const requests = await Promise.all(
      Array.from({ length: 4 }, () => fixture(email)),
    );
    const statuses = (await Promise.all(requests.map((f) => send(f)))).map(
      (response) => response.statusCode,
    );
    expect(statuses.sort()).toEqual([200, 200, 429, 429]);
    await db
      .update(signerVerifications)
      .set({ sentAt: new Date(Date.now() - 2 * 60 * 60_000) })
      .where(eq(signerVerifications.email, email));
    const next = await fixture(email);
    expect((await send(next)).statusCode, "60 in the last day").toBe(429);
    await db
      .update(signerVerifications)
      .set({ sentAt: new Date(Date.now() - 25 * 60 * 60_000) })
      .where(eq(signerVerifications.invitationId, earlier.invitationId));
    expect((await send(next)).statusCode).toBe(200);
  });

  it("limits the codes a day for all requests of one account", async () => {
    const configured = config.DAILY_SIGNING_EMAILS;
    onTestFinished(() => {
      config.DAILY_SIGNING_EMAILS = configured;
    });
    config.DAILY_SIGNING_EMAILS = 5; // Never fewer than 600 codes.
    const earlier = await fixture();
    await sentEarlier(earlier, 599, 5 * 60);
    const sameAccount = [await fixture(), await fixture()];
    const [{ userId }] = await db
      .select({ userId: documents.userId })
      .from(documents)
      .where(eq(documents.id, earlier.documentId));
    for (const f of sameAccount)
      await db
        .update(documents)
        .set({ userId })
        .where(eq(documents.id, f.documentId));
    const answers = await Promise.all(sameAccount.map((f) => send(f)));
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([
      200, 429,
    ]);
    expect(
      answers.find((answer) => answer.statusCode === 429)!.json().message,
    ).toContain("The sender's documents");
    expect((await send(await fixture())).statusCode, "other account").toBe(200);
    config.DAILY_SIGNING_EMAILS = 201; // Three for each: 603, of which 600 are used.
    const refused = sameAccount[answers.findIndex((a) => a.statusCode === 429)];
    expect((await send(refused)).statusCode).toBe(200);
  });

  it("does not count the right codes as guesses", async () => {
    const email = `${randomUUID()}@example.test`;
    for (let index = 0; index < 11; index++)
      await verify(new Browser(), await fixture(email));
  });
});
describe("Account holders prove the invited address with their authenticator", () => {
  it("accepts the account's authenticator code once and records it as the proof", async () => {
    const f = await fixture(),
      account = await signerAccount(f.email),
      signer = new Browser();
    const status = (await signer.request(`/sign/${f.token}`)).json()
      .verification;
    expect(status).toMatchObject({
      verified: false,
      authenticatorAvailable: true,
      accountSession: false,
    });
    const code = totp(account.uri);
    const accepted = await signer.request(
      `/sign/${f.token}/verification/authenticator`,
      { revision: f.revision, code },
    );
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.headers["set-cookie"]).toContain("HttpOnly");
    // The same code cannot open the request a second time.
    const replay = await new Browser().request(
      `/sign/${f.token}/verification/authenticator`,
      { revision: f.revision, code },
    );
    expect(replay.statusCode).toBe(400);
    expect(
      (await signer.request(`/sign/${f.token}`)).json().verification.verified,
    ).toBe(true);
    const reviewId = await reviewed(signer, f);
    const signed = await signer.request(
      `/sign/${f.token}`,
      acceptance(f, reviewId),
    );
    expect(signed.statusCode, signed.body).toBe(200);
    expect(await signedAuthentication(f)).toMatchObject({
      method: "account-authenticator",
      factor: "code",
      accountId: account.id,
      email: f.email,
    });
    // No email was needed.
    expect(
      mailbox.messages.some(
        (mail) =>
          mail.to === f.email && mail.subject.includes("verification code"),
      ),
    ).toBe(false);
  });
  it("limits wrong codes per request and offers nothing to addresses without an authenticator", async () => {
    const f = await fixture(),
      account = await signerAccount(f.email);
    const right = totp(account.uri),
      wrong = right === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++)
      expect(
        (
          await new Browser().request(
            `/sign/${f.token}/verification/authenticator`,
            { revision: f.revision, code: wrong },
          )
        ).statusCode,
      ).toBe(400);
    expect(
      (
        await new Browser().request(
          `/sign/${f.token}/verification/authenticator`,
          { revision: f.revision, code: right },
        )
      ).statusCode,
    ).toBe(429);
    // The email code still works after the authenticator is locked out.
    await verify(new Browser(), f);
    const plain = await fixture();
    await signerAccount(plain.email, false);
    expect(
      (await new Browser().request(`/sign/${plain.token}`)).json().verification,
    ).toMatchObject({ authenticatorAvailable: false, accountSession: false });
    expect(
      (
        await new Browser().request(
          `/sign/${plain.token}/verification/authenticator`,
          { revision: plain.revision, code: right },
        )
      ).statusCode,
    ).toBe(400);
  });
  it("lets a session confirmed with the authenticator continue without a code, but not a password-only one", async () => {
    const f = await fixture(),
      account = await signerAccount(f.email);
    expect(
      (await account.browser.request(`/sign/${f.token}`)).json().verification
        .accountSession,
    ).toBe(true);
    expect(
      (
        await new Browser().request(`/sign/${f.token}/verification/account`, {
          revision: f.revision,
        })
      ).statusCode,
    ).toBe(403);
    const continued = await account.browser.request(
      `/sign/${f.token}/verification/account`,
      { revision: f.revision },
    );
    expect(continued.statusCode, continued.body).toBe(200);
    const reviewId = await reviewed(account.browser, f);
    expect(
      (
        await account.browser.request(
          `/sign/${f.token}`,
          acceptance(f, reviewId),
        )
      ).statusCode,
    ).toBe(200);
    expect(await signedAuthentication(f)).toMatchObject({
      method: "account-authenticator",
      factor: "session",
      accountId: account.id,
    });
    const plain = await fixture(),
      passwordOnly = await signerAccount(plain.email, false);
    expect(
      (await passwordOnly.browser.request(`/sign/${plain.token}`)).json()
        .verification.accountSession,
    ).toBe(false);
    expect(
      (
        await passwordOnly.browser.request(
          `/sign/${plain.token}/verification/account`,
          { revision: plain.revision },
        )
      ).statusCode,
    ).toBe(403);
    // A confirmed session for someone else's address does not count.
    expect(
      (
        await account.browser.request(
          `/sign/${plain.token}/verification/account`,
          { revision: plain.revision },
        )
      ).statusCode,
    ).toBe(403);
  });
  it("does not record a session that a recovery code confirmed as the authenticator", async () => {
    const f = await fixture(),
      account = await signerAccount(f.email);
    const proceed = () =>
      account.browser.request(`/sign/${f.token}/verification/account`, {
        revision: f.revision,
      });
    // Null: a session from before the method was kept.
    for (const mfaMethod of ["recovery-code", null]) {
      await db
        .update(session)
        .set({ mfaMethod })
        .where(eq(session.userId, account.id));
      expect(
        (await account.browser.request(`/sign/${f.token}`)).json().verification,
      ).toMatchObject({ accountSession: false, authenticatorAvailable: true });
      expect((await proceed()).statusCode).toBe(403);
    }
    await db
      .update(session)
      .set({ mfaMethod: "authenticator" })
      .where(eq(session.userId, account.id));
    expect((await proceed()).statusCode).toBe(200);
  });
  it("opens the signing record with that session too, without an email code", async () => {
    const f = await fixture(),
      account = await signerAccount(f.email);
    expect(
      (
        await account.browser.request(`/sign/${f.token}/verification/account`, {
          revision: f.revision,
        })
      ).statusCode,
    ).toBe(200);
    const reviewId = await reviewed(account.browser, f);
    expect(
      (
        await account.browser.request(
          `/sign/${f.token}`,
          acceptance(f, reviewId),
        )
      ).statusCode,
    ).toBe(200);
    const after = (await account.browser.request(`/sign/${f.token}`)).json();
    expect(after.recordVerification).toMatchObject({
      verified: false,
      accountSession: true,
      authenticatorAvailable: false,
    });
    // Signing used up its proof; the record needs one of its own.
    expect(
      (await account.browser.request(`/sign/${f.token}/record`)).statusCode,
    ).toBe(403);
    expect(
      (
        await new Browser().request(
          `/sign/${f.token}/record/verification/account`,
          { revision: after.revision },
        )
      ).statusCode,
    ).toBe(403);
    const opened = await account.browser.request(
      `/sign/${f.token}/record/verification/account`,
      { revision: after.revision },
    );
    expect(opened.statusCode, opened.body).toBe(200);
    expect(
      (await account.browser.request(`/sign/${f.token}`)).json()
        .recordVerification.verified,
    ).toBe(true);
    expect(
      (await account.browser.request(`/sign/${f.token}/record`)).statusCode,
    ).toBe(200);
    expect(
      mailbox.messages.some(
        (mail) =>
          mail.to === f.email && mail.subject.includes("verification code"),
      ),
    ).toBe(false);
  });
  it("lets an authenticator code open the account's saved signatures for that request only", async () => {
    const f = await fixture(),
      account = await signerAccount(f.email),
      other = await fixture();
    const saved = await account.browser.request("/signatures", {
      name: "Account signature",
      source: "drawn",
      png,
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const signatureId = saved.json().id as string;
    const signer = new Browser();
    // Before any proof, a bare link shows nothing from the account.
    expect((await signer.request(`/sign/${f.token}`)).json()).toMatchObject({
      canUseSavedSignature: false,
      canSaveSignature: false,
    });
    expect(
      (await signer.request(`/sign/${f.token}/signatures`)).statusCode,
    ).toBe(403);
    expect(
      (
        await signer.request(`/sign/${f.token}/verification/authenticator`, {
          revision: f.revision,
          code: totp(account.uri),
        })
      ).statusCode,
    ).toBe(200);
    // Saving still needs a session: it writes to the account.
    expect((await signer.request(`/sign/${f.token}`)).json()).toMatchObject({
      canUseSavedSignature: true,
      canSaveSignature: false,
    });
    const library = await signer.request(`/sign/${f.token}/signatures`);
    expect(library.statusCode, library.body).toBe(200);
    expect(library.json().map((s: { id: string }) => s.id)).toEqual([
      signatureId,
    ]);
    const image = await signer.request(
      `/sign/${f.token}/signatures/${signatureId}/image`,
    );
    expect(image.statusCode).toBe(200);
    expect(image.headers["content-type"]).toBe("image/png");
    // The proof belongs to this request and this browser.
    expect(
      (await signer.request(`/sign/${other.token}/signatures`)).statusCode,
    ).toBe(403);
    expect(
      (await new Browser().request(`/sign/${f.token}/signatures`)).statusCode,
    ).toBe(403);
    const reviewId = await reviewed(signer, f);
    const signed = await signer.request(`/sign/${f.token}`, {
      ...acceptance(f, reviewId),
      png: undefined,
      signatureId,
    });
    expect(signed.statusCode, signed.body).toBe(200);
    const [row] = await db
      .select({ imageKey: invitations.imageKey })
      .from(invitations)
      .where(eq(invitations.id, f.invitationId));
    expect(row.imageKey).toBeTruthy();
    // Signing used up the proof, and the library closes with it.
    expect(
      (await signer.request(`/sign/${f.token}/signatures`)).statusCode,
    ).toBe(403);
  });
  it("keeps saved signatures closed after an email code without a session", async () => {
    const f = await fixture(),
      account = await signerAccount(f.email);
    const saved = await account.browser.request("/signatures", {
      name: "Account signature",
      source: "drawn",
      png,
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const signer = new Browser();
    await verify(signer, f);
    expect(
      (await signer.request(`/sign/${f.token}`)).json().canUseSavedSignature,
    ).toBe(false);
    expect(
      (await signer.request(`/sign/${f.token}/signatures`)).statusCode,
    ).toBe(403);
    const reviewId = await reviewed(signer, f);
    const refused = await signer.request(`/sign/${f.token}`, {
      ...acceptance(f, reviewId),
      png: undefined,
      signatureId: saved.json().id,
    });
    expect(refused.statusCode).toBe(403);
  });
  it("keeps the email check for the record when the session is password-only", async () => {
    const f = await fixture(),
      passwordOnly = await signerAccount(f.email, false);
    const browser = passwordOnly.browser;
    await verify(browser, f);
    const reviewId = await reviewed(browser, f);
    expect(
      (await browser.request(`/sign/${f.token}`, acceptance(f, reviewId)))
        .statusCode,
    ).toBe(200);
    const after = (await browser.request(`/sign/${f.token}`)).json();
    expect(after.recordVerification).toMatchObject({
      verified: false,
      accountSession: false,
    });
    expect(
      (
        await browser.request(`/sign/${f.token}/record/verification/account`, {
          revision: after.revision,
        })
      ).statusCode,
    ).toBe(403);
  });
});
