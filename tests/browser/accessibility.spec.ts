import { test, expect, type Page, type Locator } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import { SIGNING_CONSENT } from "../../shared/signing-consent";
import { samplePdf } from "../fixtures";
import { editorFixture } from "../helpers/editor-fixture";

// Page titles, focus after navigation, contrast of focus rings and field
// edges, and the signing page's view of the signer's field. Every request is
// mocked; the people are made up.
const token = "accessibility-fixture-token";

async function capture(page: Page, name: string) {
  const dir = process.env.ACCESSIBILITY_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
}

async function signingPage(page: Page, fieldY: number) {
  const bytes = await samplePdf(false);
  const pdf = await PDFDocument.load(bytes);
  const pages = pdf.getPages().map((pdfPage) => {
    const { width, height } = pdfPage.getCropBox();
    return { width, height, rotation: 0 };
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET")
      return route.fulfill({
        status: 405,
        json: { message: "Unexpected fixture write" },
      });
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
          documentName: "Field agreement.pdf",
          pages,
          field: {
            id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
            pageIndex: 0,
            x: 0.55,
            y: fieldY,
            width: 0.3,
            height: 0.06,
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
    return route.fulfill({
      status: 404,
      json: { message: "Unmocked fixture endpoint" },
    });
  });
  await page.goto(`/sign/${token}`);
  await expect(page.locator(".pdf-overlay").first()).toBeVisible();
}

async function insideStage(page: Page, element: Locator) {
  const stage = await page.locator(".pdf-stage").boundingBox();
  const box = await element.boundingBox();
  expect(stage && box).toBeTruthy();
  return (
    box!.y >= stage!.y - 1 &&
    box!.y + box!.height <= stage!.y + stage!.height + 1
  );
}

const focusedText = (page: Page) =>
  page.evaluate(() => ({
    tag: document.activeElement?.tagName,
    text: document.activeElement?.textContent?.trim(),
  }));

test("every page names itself in the tab, and focus moves to the new page's heading", async ({
  page,
}) => {
  await editorFixture(page);
  await page.goto("/documents");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Documents");
  await expect(page).toHaveTitle("Documents · PaperSign");
  // The first page keeps the browser's own focus.
  expect((await focusedText(page)).tag).toBe("BODY");

  // A keyboard user follows a link in the navigation.
  await page.getByRole("link", { name: "My signatures" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveTitle("My signatures · PaperSign");
  await expect
    .poll(() => focusedText(page))
    .toEqual({ tag: "H1", text: "Your signatures" });
  // The next Tab starts on the new page, not in the navigation.
  await page.keyboard.press("Tab");
  expect(
    await page.evaluate(() =>
      document.getElementById("main")!.contains(document.activeElement),
    ),
  ).toBe(true);

  // A page that loads its heading later still gets focus, and names the document.
  await page.getByRole("link", { name: "Documents", exact: true }).click();
  await page.getByRole("link", { name: /Editor fixture\.pdf/ }).click();
  await expect(page).toHaveTitle("Editor fixture.pdf · PaperSign");
  await expect
    .poll(() => focusedText(page))
    .toEqual({ tag: "H1", text: "Editor fixture.pdf" });
});

test("focus rings and field edges keep 3:1 contrast", async ({ page }) => {
  await editorFixture(page);
  await page.goto("/signatures");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  // On the deep green navigation the ring is light.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const navLink = page.getByRole("link", { name: "Documents", exact: true });
  await navLink.focus();
  await expect(navLink).toHaveCSS("outline-color", "rgb(207, 230, 214)");
  await capture(page, "focus-ring-navigation");
  // On the light workspace it stays green.
  const field = page.getByRole("textbox").first();
  await field.focus();
  await expect(field).toHaveCSS("outline-color", "rgb(51, 126, 102)");
  await expect(field).toHaveCSS("border-top-color", "rgb(122, 142, 128)");
});

test("the signing page opens on the signer's field, also low on the page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  await signingPage(page, 0.86);
  await expect(page).toHaveTitle("Sign Field agreement.pdf · PaperSign");
  const field = page.getByRole("img", { name: "Avery Lindqvist" });
  await expect(field).toBeVisible();
  await expect.poll(() => insideStage(page, field)).toBe(true);
  await capture(page, "signing-opens-on-field");
});

test("a signer on a phone can zoom the document and back", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signingPage(page, 0.3);
  const stage = page.locator(".pdf-stage");
  const sheet = page.locator(".pdf-page").first();
  const zoomIn = page.getByRole("button", { name: "Zoom in" });
  const zoomOut = page.getByRole("button", { name: "Zoom out" });
  const level = page.getByRole("group", { name: "Zoom" }).locator("output");
  await expect(level).toHaveText("100%");
  await expect(zoomOut).toBeDisabled();
  const fitted = (await sheet.boundingBox())!.width;
  const stageWidth = (await stage.boundingBox())!.width;
  expect(fitted).toBeLessThanOrEqual(stageWidth);
  await capture(page, "signing-phone-zoom-100");

  await zoomIn.click();
  await zoomIn.click();
  await expect(level).toHaveText("200%");
  await expect
    .poll(async () => (await sheet.boundingBox())!.width)
    .toBeGreaterThan(fitted * 1.9);
  // The wider page scrolls sideways inside the stage, not the whole page.
  expect(
    await stage.evaluate(
      (element) => element.scrollWidth > element.clientWidth,
    ),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  // The signer's field is still drawn on the zoomed page.
  await expect(
    page.getByRole("img", { name: "Avery Lindqvist" }),
  ).toBeVisible();
  await capture(page, "signing-phone-zoom-200");

  await zoomIn.click();
  await expect(level).toHaveText("300%");
  await expect(zoomIn).toBeDisabled();
  for (let step = 0; step < 3; step++) await zoomOut.click();
  await expect(level).toHaveText("100%");
  await expect
    .poll(async () => Math.round((await sheet.boundingBox())!.width))
    .toBe(Math.round(fitted));
});
