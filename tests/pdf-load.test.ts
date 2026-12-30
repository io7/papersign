import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
const pdf = vi.hoisted(() => ({
  renders: 0,
  inspect: undefined as undefined | (() => never),
  // Renders wait here until the test lets them finish.
  hold: Promise.resolve(),
  release: () => {},
}));
vi.mock("../server/mail.js", () => ({
  mailConfigured: () => true,
  sendSecurityMail: async () => {},
}));
vi.mock("../server/pdf.js", async (original) => {
  const actual = await original<typeof import("../server/pdf.js")>();
  return {
    ...actual,
    inspectPdf: async (key: string) =>
      pdf.inspect ? pdf.inspect() : actual.inspectPdf(key),
    renderPdf: async () => {
      pdf.renders++;
      await pdf.hold;
      return Buffer.from("%PDF-synthetic render");
    },
  };
});
import { buildApp } from "../server/app.js";
import { db, pool } from "../server/db.js";
import {
  documents,
  evidenceRecords,
  invitations,
  signatures,
  signerVerifications,
} from "../server/schema.js";
import { createSlots } from "../server/slots.js";
import { filePath, sha256, storeFile } from "../server/storage.js";
import { samplePdf, signaturePng } from "./fixtures.js";
import {
  Fixtures,
  InProcessBrowser,
  requireIsolatedDatabase,
} from "./helpers/in-process.js";

const fixtures = new Fixtures();
let app: FastifyInstance,
  owner: Awaited<ReturnType<Fixtures["owner"]>>,
  signatureId = "",
  cases = 0;
beforeAll(async () => {
  requireIsolatedDatabase();
  app = await buildApp();
  owner = await fixtures.owner(app);
  signatureId = randomUUID();
  await db.insert(signatures).values({
    id: signatureId,
    userId: owner.id,
    name: "Fixture signature",
    source: "drawn",
    fileKey: await storeFile(await signaturePng(), "png"),
    width: 240,
    height: 80,
  });
});
beforeEach(() => {
  pdf.renders = 0;
  pdf.inspect = undefined;
  // Every case has its own rate-limit counts.
  owner.browser.ip = `127.55.0.${++cases}`;
});
afterEach(() => pdf.release());
afterAll(async () => {
  await fixtures.remove();
  await app?.close();
  await pool.end();
});
function holdRenders() {
  pdf.hold = new Promise((resolve) => {
    pdf.release = resolve;
  });
}
const until = (ready: () => boolean) =>
  vi.waitFor(() => expect(ready()).toBe(true), { timeout: 10_000 });

const signedDraft = () =>
  fixtures.document(owner.id, {
    placements: [
      {
        id: randomUUID(),
        signatureId,
        pageIndex: 0,
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.1,
      },
    ],
  });
const review = (document: { id: string; revision: number }) =>
  owner.browser.request(`/documents/${document.id}/review`, {
    revision: document.revision,
  });
const reviewsOf = (documentId: string) =>
  db
    .select()
    .from(evidenceRecords)
    .where(
      and(
        eq(evidenceRecords.documentId, documentId),
        eq(evidenceRecords.kind, "review"),
      ),
    );
/** The second signer's turn, in a browser that has proved the mailbox. */
async function secondSigner() {
  const document = await fixtures.document(owner.id, { status: "awaiting" });
  const first = await fixtures.invitation(document.id, 1, {
    state: "signed",
    signedAt: new Date(),
    imageKey: await storeFile(await signaturePng(), "png"),
  });
  await fixtures.acceptance(document.id, first.id);
  const signer = await fixtures.invitation(document.id, 2);
  const id = randomUUID(),
    secret = randomBytes(32).toString("base64url");
  await db.insert(signerVerifications).values({
    id,
    invitationId: signer.id,
    documentId: document.id,
    purpose: "sign",
    revision: document.revision,
    email: signer.email,
    secretHash: sha256(secret),
    deliveredAt: new Date(),
    verifiedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
  const browser = new InProcessBrowser(app);
  browser.cookies.set(
    `papersign_sign_${sha256(signer.id).slice(0, 16)}`,
    `${id}.${secret}`,
  );
  return {
    document,
    signer,
    open: () =>
      browser.request(
        `/sign/${signer.token}/pdf?revision=${document.revision}`,
      ),
  };
}

describe("Preparing a PDF for review", () => {
  it("holds no database connection or lock while PDFs render", async () => {
    const drafts = await Promise.all(Array.from({ length: 9 }, signedDraft));
    const signing = await secondSigner();
    holdRenders();
    const reviews = drafts.map(review);
    const opened = signing.open();
    // More renders at once than the pool has connections (8).
    await until(() => pdf.renders === 10);
    expect(pool.totalCount - pool.idleCount).toBe(0);
    for (const document of [...drafts, signing.document])
      await db.transaction((tx) =>
        tx.execute(
          sql`select id from document where id = ${document.id} for update nowait`,
        ),
      );
    expect((await app.inject({ url: "/api/health" })).statusCode).toBe(200);
    pdf.release();
    for (const response of await Promise.all([...reviews, opened]))
      expect(response.statusCode, response.body).toBe(200);
  });

  it("returns the kept review without another render", async () => {
    const draft = await signedDraft();
    const first = (await review(draft)).json();
    expect((await review(draft)).json()).toEqual(first);
    const signing = await secondSigner();
    const opened = await signing.open();
    expect((await signing.open()).headers["x-papersign-review"]).toBe(
      opened.headers["x-papersign-review"],
    );
    expect(pdf.renders).toBe(2);
  });

  it("checks the stored original every time, also when a review is kept", async () => {
    const draft = await signedDraft();
    expect((await review(draft)).statusCode).toBe(200);
    await writeFile(filePath(draft.fileKey), "%PDF-another original");
    const refused = await review(draft);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().message).toContain("integrity check");
  });

  it("keeps nothing when the document changed during the render", async () => {
    const draft = await signedDraft();
    const signing = await secondSigner();
    holdRenders();
    const reviewed = review(draft),
      opened = signing.open();
    await until(() => pdf.renders === 2);
    await db
      .update(documents)
      .set({ placements: [], revision: draft.revision + 1 })
      .where(eq(documents.id, draft.id));
    await db
      .update(invitations)
      .set({ state: "revoked" })
      .where(eq(invitations.id, signing.signer.id));
    pdf.release();
    expect((await reviewed).statusCode).toBe(409);
    expect((await opened).statusCode).toBe(404);
    expect(await reviewsOf(draft.id)).toEqual([]);
    expect(await reviewsOf(signing.document.id)).toEqual([]);
  });

  it("keeps one review when the same version is requested twice at once", async () => {
    const draft = await signedDraft();
    holdRenders();
    const requests = [review(draft), review(draft)];
    await until(() => pdf.renders === 2);
    pdf.release();
    const [first, second] = await Promise.all(requests);
    expect(second.json()).toEqual(first.json());
    expect(await reviewsOf(draft.id)).toHaveLength(1);
  });

  it("limits how often a review can be requested", async () => {
    const draft = await signedDraft();
    for (let count = 0; count < 15; count++)
      expect((await review(draft)).statusCode).toBe(200);
    expect((await review(draft)).statusCode).toBe(429);
  });
});

describe("PDF processes", () => {
  it("run in a fixed number of slots, and the rest wait in order", async () => {
    const inSlot = createSlots({
      running: 2,
      waiting: 2,
      patience: 1_000,
      busy: () => new Error("busy"),
    });
    let running = 0,
      most = 0;
    const order: number[] = [];
    const job = (id: number) =>
      inSlot(async () => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running--;
        order.push(id);
        if (id === 1) throw new Error("failed");
        return id;
      });
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(job));
    expect(
      results.map((result) =>
        result.status === "fulfilled" ? result.value : result.reason.message,
      ),
    ).toEqual(["failed", 2, 3, 4, "busy"]);
    expect(most).toBe(2);
    expect(order).toEqual([1, 2, 3, 4]);
    // Every slot is free again.
    expect(await Promise.all([6, 7, 8, 9].map(job))).toEqual([6, 7, 8, 9]);
  });

  it("stop waiting after a while and leave the queue", async () => {
    const inSlot = createSlots({
      running: 1,
      waiting: 1,
      patience: 30,
      busy: () => new Error("busy"),
    });
    let finish = () => {};
    const long = inSlot(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await expect(inSlot(async () => "late")).rejects.toThrow("busy");
    finish();
    await long;
    expect(await inSlot(async () => "next")).toBe("next");
  });

  it("answer clearly when too many PDFs are waiting, also for an upload", async () => {
    const { inspectPdf } =
      await vi.importActual<typeof import("../server/pdf.js")>(
        "../server/pdf.js",
      );
    const { fileKey } = await fixtures.document(owner.id);
    // Two run and twelve wait.
    const results = await Promise.allSettled(
      Array.from({ length: 15 }, () => inspectPdf(fileKey)),
    );
    const refused = results.filter((result) => result.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toMatchObject({ statusCode: 503 });
    pdf.inspect = () => {
      throw refused[0].reason;
    };
    const boundary = "papersign-fixture";
    const upload = await app.inject({
      method: "POST",
      url: "/api/documents",
      remoteAddress: owner.browser.ip,
      headers: {
        ...owner.browser.headers,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="busy.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
        ),
        await samplePdf(false),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    expect(upload.statusCode).toBe(503);
    expect(upload.json().message).toContain("many PDFs right now");
  });
});
