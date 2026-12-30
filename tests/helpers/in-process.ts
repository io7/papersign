import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { config } from "../../server/config.js";
import { db } from "../../server/db.js";
import {
  audit,
  documents,
  evidenceRecords,
  exportsTable,
  invitations,
  signatures,
  signerVerifications,
  user,
} from "../../server/schema.js";
import { removeFile, seal, sha256, storeFile } from "../../server/storage.js";
import type { Placement } from "../../shared/types.js";
import { samplePdf } from "../fixtures.js";

/** For suites that run the app in this process: only the disposable database. */
export function requireIsolatedDatabase() {
  const url = new URL(config.DATABASE_URL);
  if (url.hostname !== "127.0.0.1" || url.port !== "54376")
    throw new Error(
      "These tests require isolated PostgreSQL on 127.0.0.1:54376.",
    );
}

let clients = 0;
/** A browser with its own cookies and address, so its own rate-limit counts. */
export class InProcessBrowser {
  cookies = new Map<string, string>();
  constructor(
    private app: FastifyInstance,
    public ip = `127.52.${process.pid % 250}.${++clients}`,
  ) {}
  get headers() {
    return {
      Origin: config.APP_URL,
      "X-PaperSign": "1",
      Cookie: [...this.cookies]
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
    };
  }
  async request(
    path: string,
    body?: unknown,
    method: "GET" | "POST" | "PUT" = body === undefined ? "GET" : "POST",
  ) {
    const response = await this.app.inject({
      method,
      url: `/api${path}`,
      remoteAddress: this.ip,
      headers: {
        ...this.headers,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    for (const cookie of response.cookies)
      this.cookies.set(cookie.name, cookie.value);
    return response;
  }
}

/** Synthetic rows and files, removed again by `remove`. */
export class Fixtures {
  private users: string[] = [];
  private files = new Set<string>();

  /** A signed-in account with a verified address. */
  async owner(app: FastifyInstance) {
    const browser = new InProcessBrowser(app),
      email = `owner-${randomUUID()}@example.test`,
      password = `Fixture-${randomUUID()}!`;
    await browser.request("/auth/sign-up/email", {
      name: "Fixture owner",
      email,
      password,
    });
    const [account] = await db
      .update(user)
      .set({ emailVerified: true })
      .where(eq(user.email, email))
      .returning();
    this.users.push(account.id);
    const signedIn = await browser.request("/auth/sign-in/email", {
      email,
      password,
    });
    if (signedIn.statusCode !== 200) throw new Error(signedIn.body);
    return { browser, id: account.id, email };
  }
  async document(
    userId: string,
    values: Partial<typeof documents.$inferInsert> = {},
  ) {
    const bytes = await samplePdf(false),
      fileKey = await storeFile(bytes, "pdf");
    this.files.add(fileKey);
    const [document] = await db
      .insert(documents)
      .values({
        id: randomUUID(),
        userId,
        name: "Synthetic agreement.pdf",
        byteSize: bytes.length,
        fileKey,
        previewKey: fileKey,
        sourceHash: sha256(bytes),
        pages: [{ width: 600, height: 800, rotation: 0 }],
        placements: [] as Placement[],
        ...values,
      })
      .returning();
    return document;
  }
  async invitation(
    documentId: string,
    signingOrder: number,
    values: Partial<typeof invitations.$inferInsert> = {},
  ) {
    const token = randomBytes(32).toString("base64url"),
      id = randomUUID();
    const [invitation] = await db
      .insert(invitations)
      .values({
        id,
        documentId,
        name: `Signer ${signingOrder}`,
        email: `${id}@example.test`,
        signingOrder,
        tokenHash: sha256(token),
        sealedToken: seal(token),
        field: {
          id: randomUUID(),
          pageIndex: 0,
          x: 0.1,
          y: 0.1 * signingOrder,
          width: 0.3,
          height: 0.08,
        },
        expiresAt: new Date(Date.now() + 86_400_000),
        ...values,
      })
      .returning();
    return { ...invitation, token };
  }
  /** A consent record that only marks the document as signed by this actor. */
  async acceptance(documentId: string, actor: string, sequence = 1) {
    await db.insert(evidenceRecords).values({
      id: randomUUID(),
      documentId,
      sequence,
      kind: "acceptance",
      actor,
      revision: 1,
      body: {},
      files: [],
      hash: "0".repeat(64),
      createdAt: new Date(),
    });
  }
  async finishExports() {
    await db
      .update(exportsTable)
      .set({ state: "failed", error: "Synthetic export" })
      .where(
        and(
          inArray(exportsTable.state, ["queued", "working"]),
          inArray(
            exportsTable.documentId,
            db
              .select({ id: documents.id })
              .from(documents)
              .where(inArray(documents.userId, this.users)),
          ),
        ),
      );
  }
  async remove() {
    if (this.users.length) {
      const owned = await db
        .select()
        .from(documents)
        .where(inArray(documents.userId, this.users));
      const ids = owned.map((document) => document.id);
      for (const document of owned) {
        this.files.add(document.fileKey);
        if (document.previewKey) this.files.add(document.previewKey);
      }
      if (ids.length) {
        for (const row of await db
          .delete(evidenceRecords)
          .where(inArray(evidenceRecords.documentId, ids))
          .returning())
          for (const file of row.files) this.files.add(file.fileKey);
        for (const row of await db
          .delete(exportsTable)
          .where(inArray(exportsTable.documentId, ids))
          .returning())
          if (row.fileKey) this.files.add(row.fileKey);
        await db.delete(audit).where(inArray(audit.documentId, ids));
        await db
          .delete(signerVerifications)
          .where(inArray(signerVerifications.documentId, ids));
        for (const row of await db
          .delete(invitations)
          .where(inArray(invitations.documentId, ids))
          .returning())
          if (row.imageKey) this.files.add(row.imageKey);
        await db.delete(documents).where(inArray(documents.id, ids));
      }
      for (const row of await db
        .delete(signatures)
        .where(inArray(signatures.userId, this.users))
        .returning())
        this.files.add(row.fileKey);
      await db.delete(user).where(inArray(user.id, this.users));
    }
    for (const file of this.files) await removeFile(file);
  }
}
