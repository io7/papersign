import { test, expect, type Page } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { SIGNING_CONSENT } from "../../shared/signing-consent";
import { normalizeSignature } from "../../server/storage";
import { samplePdf, signaturePng, whiteSignaturePng } from "../fixtures";

// The signer accepts the document with the signature they see in it, so the page
// must show the image that the server stores. Every request is mocked.
const token = "signature-preview-fixture-token";

async function signingPage(page: Page) {
  const bytes = await samplePdf(false);
  const pdf = await PDFDocument.load(bytes);
  const pages = pdf.getPages().map((pdfPage) => {
    const { width, height } = pdfPage.getCropBox();
    return { width, height, rotation: 0 };
  });
  const submitted: { png: string }[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path === `/api/sign/${token}`) {
      submitted.push(request.postDataJSON());
      return route.fulfill({ status: 409, json: { message: "Fixture end" } });
    }
    if (path === "/api/me") return route.fulfill({ json: { user: null } });
    if (path === "/api/config")
      return route.fulfill({ json: { emailEnabled: true } });
    if (path === `/api/sign/${token}/pdf`)
      return route.fulfill({
        contentType: "application/pdf",
        headers: {
          "X-PaperSign-Review": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        },
        body: bytes,
      });
    if (path === `/api/sign/${token}`)
      return route.fulfill({
        json: {
          name: "Avery Lindqvist",
          documentName: "Preview agreement.pdf",
          pages,
          field: {
            id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
            pageIndex: 0,
            x: 0.1,
            y: 0.45,
            width: 0.3,
            height: 0.08,
          },
          textFields: [],
          state: "pending",
          completed: false,
          signingOrder: 1,
          totalSigners: 1,
          waitingForSigners: 0,
          canSign: true,
          signingStatus: "ready",
          revision: 1,
          verification: {
            required: true,
            verified: true,
            emailHint: "a***@example.invalid",
            deliveryAvailable: true,
            authenticatorAvailable: false,
            accountSession: false,
          },
          consent: SIGNING_CONSENT,
          canUseSavedSignature: false,
          canSaveSignature: false,
          placeDate: null,
        },
      });
    return route.fulfill({ status: 404, json: { message: "Not mocked" } });
  });
  await page.goto(`/sign/${token}`);
  await expect(page.locator(".pdf-overlay").first()).toBeVisible();
  return submitted;
}

const inks: Record<string, (page: Page) => Promise<void>> = {
  "drawn with the mouse": async (page) => {
    const box = (await page.locator(".drawing-surface canvas").boundingBox())!;
    await page.mouse.move(box.x + 60, box.y + 120);
    await page.mouse.down();
    for (const [x, y] of [
      [90, 60],
      [120, 130],
      [170, 50],
      [210, 110],
    ])
      await page.mouse.move(box.x + x, box.y + y, { steps: 6 });
    await page.mouse.up();
  },
};
const uploads = {
  "uploaded on transparent": () => signaturePng(),
  "uploaded on white": () => whiteSignaturePng(),
  "uploaded and too large": async () =>
    sharp(await signaturePng())
      .resize({ width: 3300 })
      .png()
      .toBuffer(),
};
for (const [name, image] of Object.entries(uploads))
  inks[name] = async (page) => {
    await page.getByRole("button", { name: "Upload PNG", exact: true }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: "signature.png",
      mimeType: "image/png",
      buffer: await image(),
    });
  };

for (const [name, ink] of Object.entries(inks))
  test(`the signer sees the image that is stored: ${name}`, async ({
    page,
  }) => {
    const submitted = await signingPage(page);
    await ink(page);
    const shown = page.locator(".pdf-overlay .placement img");
    await expect(shown).toHaveCount(1);
    const preview = (await shown.getAttribute("src"))!;
    await expect(
      page.getByText("name, email address, signature and signing time"),
    ).toBeVisible();
    await page.getByLabel("Your full name").fill("Avery Lindqvist");
    await page.getByLabel(SIGNING_CONSENT.text).check();
    await page.getByRole("button", { name: "Agree and sign" }).click();
    await expect.poll(() => submitted.length).toBe(1);
    expect(submitted[0].png).toBe(preview);
    const stored = await normalizeSignature(preview);
    const pixels = (image: Buffer) =>
      sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const before = await pixels(
      Buffer.from(preview.slice(preview.indexOf(",") + 1), "base64"),
    );
    const after = await pixels(stored.bytes);
    expect([after.info.width, after.info.height]).toEqual([
      before.info.width,
      before.info.height,
    ]);
    // A pixel nobody can see has no colour that matters.
    let different = 0;
    for (let i = 0; i < after.data.length; i += 4)
      if (
        after.data[i + 3] !== before.data[i + 3] ||
        (after.data[i + 3] > 0 &&
          [0, 1, 2].some(
            (channel) =>
              Math.abs(after.data[i + channel] - before.data[i + channel]) > 1,
          ))
      )
        different++;
    expect(different).toBe(0);
  });
