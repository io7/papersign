import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
vi.mock("../server/mail.js", () => ({
  mailConfigured: () => true,
  sendSecurityMail: async () => {},
}));
// These tests read what is queued; nothing here is rendered.
vi.mock("../server/queue.js", () => ({ queue: { send: async () => {} } }));
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { db, pool } from "../server/db.js";
import {
  documents,
  exportsTable,
  invitations,
  signatures,
} from "../server/schema.js";
import { maySeal } from "../server/signed-state.js";
import { sha256, storeFile } from "../server/storage.js";
import { SIGNING_CONSENT } from "../shared/signing-consent.js";
import { samplePdf, signaturePng } from "./fixtures.js";
import {
  Fixtures,
  requireIsolatedDatabase,
  type InProcessBrowser,
} from "./helpers/in-process.js";

const fixtures = new Fixtures();
const POLICY = "ab".repeat(32);
const SEAL = {
  profile: "PAdES-B-LT" as const,
  signerFingerprint: "cd".repeat(32),
  timestamp: "2026-10-22T10:00:00.000Z",
  tsaFingerprint: "ef".repeat(32),
};
const configuredPolicy = config.SEAL_POLICY_ID;
let app: FastifyInstance,
  browser: InProcessBrowser,
  ownerId = "";

beforeAll(async () => {
  requireIsolatedDatabase();
  config.SEAL_POLICY_ID = POLICY;
  app = await buildApp();
  ({ browser, id: ownerId } = await fixtures.owner(app));
});
// An account may have three PDFs in preparation, and a local worker takes any
// that stay queued.
afterEach(() => fixtures.finishExports());
afterAll(async () => {
  config.SEAL_POLICY_ID = configuredPolicy;
  await fixtures.remove();
  await app?.close();
  await pool.end();
});

async function prepare(document: { id: string; revision: number }) {
  const response = await browser.request(`/documents/${document.id}/exports`, {
    rasterize: false,
    revision: document.revision,
  });
  expect(response.statusCode, response.body).toBe(202);
  return response.json() as {
    id: string;
    revision: number;
    sealPolicyId: string;
  };
}
async function canonicalExport(documentId: string) {
  const [record] = await db
    .select()
    .from(exportsTable)
    .where(
      and(
        eq(exportsTable.documentId, documentId),
        eq(exportsTable.canonical, true),
      ),
    );
  return record;
}
async function savedSignature() {
  const bytes = await signaturePng(),
    fileKey = await storeFile(bytes, "png");
  const [signature] = await db
    .insert(signatures)
    .values({
      id: randomUUID(),
      userId: ownerId,
      name: "Fixture signature",
      source: "drawn",
      fileKey,
      width: 240,
      height: 80,
    })
    .returning();
  return signature;
}

describe("The organization seal needs a completed document that somebody signed", () => {
  it("asks for no seal on a draft or on a completed document without a signature", async () => {
    const draft = await fixtures.document(ownerId);
    const unsigned = await fixtures.document(ownerId, { status: "completed" });
    for (const document of [draft, unsigned])
      expect((await prepare(document)).sealPolicyId).toBe("");
  });

  it("asks for no seal when a signed request is cancelled", async () => {
    const document = await fixtures.document(ownerId, { status: "awaiting" });
    const signer = await fixtures.invitation(document.id, 1);
    await fixtures.acceptance(document.id, signer.id);
    const cancelled = await browser.request(
      `/documents/${document.id}/cancel`,
      { revision: document.revision, reason: "Fixture" },
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect((await canonicalExport(document.id)).sealPolicyId).toBe("");
    expect((await prepare(cancelled.json())).sealPolicyId).toBe("");
  });

  it("asks for the seal when the owner finalizes their own signature", async () => {
    const signature = await savedSignature();
    const document = await fixtures.document(ownerId, {
      placements: [
        {
          id: randomUUID(),
          signatureId: signature.id,
          pageIndex: 0,
          x: 0.1,
          y: 0.2,
          width: 0.3,
          height: 0.1,
        },
      ],
    });
    const review = await browser.request(`/documents/${document.id}/review`, {
      revision: document.revision,
    });
    expect(review.statusCode, review.body).toBe(200);
    const finalized = await browser.request(
      `/documents/${document.id}/finalize`,
      {
        revision: document.revision,
        reviewId: review.json().reviewId,
        consent: true,
        consentVersion: SIGNING_CONSENT.version,
      },
    );
    expect(finalized.statusCode, finalized.body).toBe(202);
    expect((await canonicalExport(document.id)).sealPolicyId).toBe(POLICY);
  });

  it("answers the worker from the document's state now, not from the queued policy", async () => {
    const document = await fixtures.document(ownerId, { status: "awaiting" });
    const target = { documentId: document.id, revision: document.revision };
    await fixtures.acceptance(document.id, `owner:${ownerId}`);
    expect(await maySeal(target)).toBe(false);
    await db
      .update(documents)
      .set({ status: "completed" })
      .where(eq(documents.id, document.id));
    expect(await maySeal(target)).toBe(true);
    // An export queued from an earlier revision is not the final PDF.
    expect(await maySeal({ ...target, revision: 0 })).toBe(false);
    await db
      .update(documents)
      .set({ status: "cancelled" })
      .where(eq(documents.id, document.id));
    expect(await maySeal(target)).toBe(false);
  });
});

describe("Exports that an earlier release prepared for a draft", () => {
  /** That release asked for the configured seal on every export. */
  async function earlierExport(
    document: { id: string; revision: number },
    values: Partial<typeof exportsTable.$inferInsert> = {},
  ) {
    const id = randomUUID();
    await db.insert(exportsTable).values({
      id,
      documentId: document.id,
      revision: document.revision,
      rasterize: false,
      sealPolicyId: POLICY,
      originalKey: "fixture",
      layers: [],
      ...values,
    });
    return id;
  }

  it.each(["queued", "working"])(
    "are used while %s, because the worker finishes them without a seal",
    async (state) => {
      const drafts = await Promise.all(
        Array.from({ length: config.MAX_ACTIVE_EXPORTS }, () =>
          fixtures.document(ownerId),
        ),
      );
      const waiting = [];
      for (const draft of drafts)
        waiting.push(await earlierExport(draft, { state }));
      // The account is at its limit, so a second export would be refused.
      expect((await prepare(drafts[0])).id).toBe(waiting[0]);
    },
  );

  it("are not handed out again once they carry a seal", async () => {
    const draft = await fixtures.document(ownerId);
    const sealed = await earlierExport(draft, {
      state: "ready",
      seal: SEAL,
    });
    const prepared = await prepare(draft);
    expect(prepared.id).not.toBe(sealed);
    expect(prepared.sealPolicyId).toBe("");
  });

  it("do not stand in for the sealed download of a signed document", async () => {
    const document = await fixtures.document(ownerId, { status: "completed" });
    await fixtures.acceptance(document.id, `owner:${ownerId}`);
    const other = await earlierExport(document, { sealPolicyId: "" });
    const prepared = await prepare(document);
    expect(prepared.id).not.toBe(other);
    expect(prepared.sealPolicyId).toBe(POLICY);
  });
});

describe("What the editor is told about downloads", () => {
  it("names the version an export was made from", async () => {
    const draft = await fixtures.document(ownerId, { revision: 4 });
    const prepared = await prepare(draft);
    expect(prepared.revision).toBe(4);
    const info = await browser.request(`/exports/${prepared.id}`);
    expect(info.json().revision).toBe(4);
  });

  it("says whether the completed PDF carries a seal", async () => {
    for (const seal of [null, SEAL]) {
      const document = await fixtures.document(ownerId, {
        status: "completed",
      });
      await db.insert(exportsTable).values({
        id: randomUUID(),
        documentId: document.id,
        revision: document.revision,
        rasterize: false,
        canonical: true,
        evidenceComplete: false,
        originalKey: "fixture",
        layers: [],
        state: "ready",
        seal,
      });
      const record = await browser.request(`/documents/${document.id}/record`);
      expect(record.json()).toMatchObject({
        state: "ready",
        sealed: seal !== null,
      });
    }
  });
});

describe("Download names", () => {
  async function readyExport(document: { id: string; revision: number }) {
    const bytes = await samplePdf(false),
      fileKey = await storeFile(bytes, "pdf"),
      id = randomUUID();
    await db.insert(exportsTable).values({
      id,
      documentId: document.id,
      revision: document.revision,
      rasterize: false,
      originalKey: fileKey,
      layers: [],
      state: "ready",
      fileKey,
      sha256: sha256(bytes),
    });
    return id;
  }
  async function download(id: string) {
    const response = await browser.request(`/exports/${id}/download`);
    expect(response.statusCode, response.body).toBe(200);
    const info = (await browser.request(`/exports/${id}`)).json();
    return {
      disposition: String(response.headers["content-disposition"]),
      signed: info.signed as boolean,
    };
  }

  it("says signed only when somebody signed that version", async () => {
    const document = await fixtures.document(ownerId);
    const early = await readyExport(document);
    expect(await download(early)).toEqual({
      disposition: `attachment; filename="document.pdf"; filename*=UTF-8''Synthetic%20agreement.pdf`,
      signed: false,
    });
    await fixtures.acceptance(document.id, `owner:${ownerId}`);
    const [completed] = await db
      .update(documents)
      .set({ status: "completed", revision: document.revision + 1 })
      .where(eq(documents.id, document.id))
      .returning();
    expect(await download(await readyExport(completed))).toEqual({
      disposition: `attachment; filename="signed.pdf"; filename*=UTF-8''Synthetic%20agreement-signed.pdf`,
      signed: true,
    });
    // The download made before anybody signed keeps its plain name.
    expect((await download(early)).signed).toBe(false);
  });
});

describe("Revoking the last pending request", () => {
  const revoke = (documentId: string, invitationId: string) =>
    browser.request(
      `/documents/${documentId}/invitations/${invitationId}/revoke`,
      {},
    );

  it("is refused while nobody has signed, and changes nothing", async () => {
    const document = await fixtures.document(ownerId, { status: "awaiting" });
    const first = await fixtures.invitation(document.id, 1);
    const last = await fixtures.invitation(document.id, 2);
    expect((await revoke(document.id, first.id)).statusCode).toBe(200);
    const refused = await revoke(document.id, last.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toBe(
      "Nobody else is left to sign. Cancel the document instead.",
    );
    const [invitation] = await db
      .select()
      .from(invitations)
      .where(eq(invitations.id, last.id));
    expect(invitation.state).toBe("pending");
    const [current] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, document.id));
    expect([current.status, current.revision]).toEqual([
      "awaiting",
      document.revision + 1,
    ]);
  });

  it("completes a signed document with the signatures in signing order", async () => {
    const document = await fixtures.document(ownerId, { status: "awaiting" });
    // Stored in the opposite order, as after a series of updates.
    const pending = await fixtures.invitation(document.id, 3);
    const signed = [];
    for (const order of [2, 1]) {
      const imageKey = await storeFile(await signaturePng(), "png");
      signed.unshift(imageKey);
      const signer = await fixtures.invitation(document.id, order, {
        state: "signed",
        signedAt: new Date(),
        imageKey,
      });
      await fixtures.acceptance(document.id, signer.id, order);
    }
    const response = await revoke(document.id, pending.id);
    expect(response.statusCode, response.body).toBe(200);
    const final = await canonicalExport(document.id);
    expect(
      final.layers.map((layer) => "imageKey" in layer && layer.imageKey),
    ).toEqual(signed);
    expect(final.sealPolicyId).toBe(POLICY);
  });
});

describe("A signature from before consent was recorded", () => {
  /** One signer signed then; the other still holds the queue. */
  async function earlierSignature(
    other: Partial<typeof invitations.$inferInsert>,
  ) {
    const document = await fixtures.document(ownerId, { status: "awaiting" });
    await fixtures.invitation(document.id, 1, {
      state: "signed",
      signedAt: new Date(),
      imageKey: await storeFile(await signaturePng(), "png"),
    });
    return { document, last: await fixtures.invitation(document.id, 2, other) };
  }
  const act = (documentId: string, invitationId: string, action: string) =>
    browser.request(
      `/documents/${documentId}/invitations/${invitationId}/${action}`,
      {},
    );
  const statusOf = async (id: string) =>
    (await db.select().from(documents).where(eq(documents.id, id)))[0].status;

  it("does not complete a document by continuing without the signer who declined", async () => {
    const { document, last } = await earlierSignature({
      state: "declined",
      declinedAt: new Date(),
    });
    const refused = await act(document.id, last.id, "continue");
    expect(refused.statusCode, refused.body).toBe(409);
    expect(await statusOf(document.id)).toBe("awaiting");
    const [signer] = await db
      .select()
      .from(invitations)
      .where(eq(invitations.id, last.id));
    expect(signer.continuedWithoutAt).toBeNull();
  });

  it("still completes one when the last open request is revoked, without a final record", async () => {
    const { document, last } = await earlierSignature({});
    const revoked = await act(document.id, last.id, "revoke");
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(await statusOf(document.id)).toBe("completed");
    expect(await canonicalExport(document.id)).toBeUndefined();
  });
});
