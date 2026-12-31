import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../server/db.js";
import { config } from "../server/config.js";
import { audit, documents, invitations, user } from "../server/schema.js";
import { removeFile, seal, sha256, storeFile } from "../server/storage.js";
import { DAILY_EMAILS_PER_SIGNER } from "../server/signing-mail-limit.js";
import { processSigningReminders } from "../server/signing-reminders.js";
import { samplePdf } from "./fixtures.js";
import { latestTestMail, waitForTestMail } from "./helpers/test-mail.js";

const unique = randomUUID();
const ownerId = randomUUID();
const ownerEmail = `reminder-owner-${unique}@example.invalid`;
const documentIds: string[] = [];
let file = "";

async function signingRequest(
  name: string,
  signers: { name: string; email: string; expiresInMs: number }[],
) {
  const id = randomUUID();
  documentIds.push(id);
  const bytes = await samplePdf();
  await db.insert(documents).values({
    id,
    userId: ownerId,
    name,
    fileKey: file,
    previewKey: file,
    sourceHash: sha256(bytes),
    byteSize: bytes.length,
    pages: [{ width: 612, height: 792, rotation: 0 }],
    status: "awaiting",
  });
  const rows = signers.map((signer, index) => {
    const token = randomBytes(32).toString("base64url");
    return {
      token,
      row: {
        id: randomUUID(),
        documentId: id,
        name: signer.name,
        email: signer.email,
        signingOrder: index + 1,
        tokenHash: sha256(token),
        sealedToken: seal(token),
        field: {
          id: randomUUID(),
          pageIndex: 0,
          x: 0.1,
          y: 0.2 + index * 0.2,
          width: 0.3,
          height: 0.1,
        },
        expiresAt: new Date(Date.now() + signer.expiresInMs),
      },
    };
  });
  await db.insert(invitations).values(rows.map(({ row }) => row));
  return { id, rows };
}
async function history(documentId: string, event: string) {
  return db
    .select()
    .from(audit)
    .where(and(eq(audit.documentId, documentId), eq(audit.event, event)));
}

describe("Signing reminders and expiry notices", () => {
  beforeAll(async () => {
    const url = new URL(config.DATABASE_URL);
    if (url.hostname !== "127.0.0.1" || url.port !== "54376")
      throw new Error("Local test database only");
    await db.insert(user).values({
      id: ownerId,
      name: "Alex Morgan",
      email: ownerEmail,
      emailVerified: true,
    });
    file = await storeFile(await samplePdf(), "pdf");
  });
  afterAll(async () => {
    if (documentIds.length) {
      await db.delete(audit).where(inArray(audit.documentId, documentIds));
      await db
        .delete(invitations)
        .where(inArray(invitations.documentId, documentIds));
      await db.delete(documents).where(inArray(documents.id, documentIds));
    }
    await db.delete(user).where(eq(user.id, ownerId));
    if (file) await removeFile(file);
    await pool.end();
  });

  it("reminds the current signer once, two days before the link expires", async () => {
    const current = `reminder-current-${unique}@example.invalid`;
    const waiting = `reminder-waiting-${unique}@example.invalid`;
    const name = `Lease renewal ${unique}.pdf`;
    const { id, rows } = await signingRequest(name, [
      { name: "Jordan Lee", email: current, expiresInMs: 86400_000 },
      // Inside the window too, but this signer's turn has not opened.
      { name: "Sam Rivera", email: waiting, expiresInMs: 3600_000 },
    ]);
    const mailStart = Date.now();
    await processSigningReminders();
    await processSigningReminders();
    const subject = `Reminder: Alex Morgan is waiting for your signature on ${name}`;
    const reminder = await waitForTestMail(current, subject, mailStart);
    expect(reminder.text).toContain(`/sign/${rows[0].token}`);
    expect(reminder.text).toContain(
      `This link expires on ${rows[0].row.expiresAt.toISOString().slice(0, 10)}.`,
    );
    expect(reminder.html).toContain("Review document");
    expect(
      await latestTestMail(waiting, "Reminder", mailStart),
    ).toBeUndefined();
    const events = await history(id, "reminder_sent");
    expect(events.map((event) => event.details)).toEqual([
      {
        invitationId: rows[0].row.id,
        signingOrder: 1,
        expiresAt: rows[0].row.expiresAt.toISOString(),
      },
    ]);
  });

  it("sends no reminder to somebody who had today's emails, and does not try again", async () => {
    const email = `reminder-limit-${unique}@example.invalid`;
    const { id, rows } = await signingRequest(`Limit ${unique}.pdf`, [
      { name: "Jordan Lee", email, expiresInMs: 20 * 86400_000 },
    ]);
    const invitationId = rows[0].row.id;
    await db.insert(audit).values(
      Array.from({ length: DAILY_EMAILS_PER_SIGNER }, () => ({
        id: randomUUID(),
        documentId: id,
        actor: ownerId,
        event: "invitation_email_accepted",
        details: { invitationId },
      })),
    );
    // Into the reminder window only now: a local worker looks at it as well.
    await db
      .update(invitations)
      .set({ expiresAt: new Date(Date.now() + 86400_000) })
      .where(eq(invitations.id, invitationId));
    const mailStart = Date.now();
    await processSigningReminders();
    await processSigningReminders();
    expect(await history(id, "reminder_failed")).toHaveLength(1);
    expect(await history(id, "reminder_sent")).toHaveLength(0);
    expect(await latestTestMail(email, "Reminder", mailStart)).toBeUndefined();
  });

  it("tells the owner once when the current signer's link expires", async () => {
    const current = `expiry-current-${unique}@example.invalid`;
    const name = `Expired lease ${unique}.pdf`;
    const { id, rows } = await signingRequest(name, [
      { name: "Jordan Lee", email: current, expiresInMs: -60_000 },
    ]);
    const mailStart = Date.now();
    await processSigningReminders();
    await processSigningReminders();
    const notice = await waitForTestMail(
      ownerEmail,
      `Jordan Lee's signing link for ${name} has expired`,
      mailStart,
    );
    expect(notice.text).toContain(`${config.APP_URL}/documents/${id}`);
    expect(notice.html).toContain("Open document");
    // An expired link gets no reminder.
    expect(
      await latestTestMail(current, "Reminder", mailStart),
    ).toBeUndefined();
    expect(
      (await history(id, "expiry_notice_sent")).map((event) => event.details),
    ).toEqual([
      {
        invitationId: rows[0].row.id,
        signingOrder: 1,
        expiresAt: rows[0].row.expiresAt.toISOString(),
      },
    ]);
  });

  it("sends nothing about later signers while a decline waits for the owner", async () => {
    const next = `decline-next-${unique}@example.invalid`;
    const { id, rows } = await signingRequest(`Declined ${unique}.pdf`, [
      {
        name: "Jordan Lee",
        email: `decliner-${unique}@example.invalid`,
        expiresInMs: 86400_000,
      },
      { name: "Sam Rivera", email: next, expiresInMs: 86400_000 },
    ]);
    await db
      .update(invitations)
      .set({ state: "declined", declinedAt: new Date() })
      .where(eq(invitations.id, rows[0].row.id));
    await processSigningReminders();
    expect(await history(id, "reminder_sent")).toEqual([]);
    // Once the owner continues without them, the next signer is current.
    await db
      .update(invitations)
      .set({ continuedWithoutAt: new Date() })
      .where(eq(invitations.id, rows[0].row.id));
    await processSigningReminders();
    expect(
      (await history(id, "reminder_sent")).map(
        (event) => (event.details as { invitationId: string }).invitationId,
      ),
    ).toEqual([rows[1].row.id]);
  });

  it("sends the owner no reminder or notice about their own link", async () => {
    const { id } = await signingRequest(`Own link ${unique}.pdf`, [
      { name: "Alex Morgan", email: ownerEmail, expiresInMs: 86400_000 },
    ]);
    await processSigningReminders();
    expect(await history(id, "reminder_sent")).toEqual([]);
    expect(await history(id, "expiry_notice_sent")).toEqual([]);
  });
});
