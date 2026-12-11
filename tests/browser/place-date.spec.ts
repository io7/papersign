import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import type { RecipientTextField } from "../../shared/types";
import type { PlaceDateSettings } from "../../shared/place-date";
import { SIGNING_CONSENT } from "../../shared/signing-consent";
import { samplePdf } from "../fixtures";
import { editorFixture } from "../helpers/editor-fixture";

// Suggested place and date on the signing page, in the editor's text tab and
// on the Signatures page. Every request is mocked; the people are made up.
const token = "place-date-fixture-token";
const today = new Date();
const pad = (value: number) => String(value).padStart(2, "0");
const dots = `${pad(today.getDate())}.${pad(today.getMonth() + 1)}.${today.getFullYear()}`;
const iso = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;

function textField(id: string, label: string, y: number): RecipientTextField {
  return {
    id: `dddddddd-dddd-4ddd-8ddd-${id.padStart(12, "0")}`,
    label,
    pageIndex: 0,
    x: 0.1,
    y,
    width: 0.6,
    height: 0.05,
    fontSize: 12,
  };
}
const fields = [
  textField("1", "Place / date", 0.6),
  textField("2", "Dato", 0.67),
  textField("3", "Title", 0.74),
];

async function capture(page: Page, name: string) {
  const dir = process.env.PLACE_DATE_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
}

async function signingPage(
  page: Page,
  options: {
    placeDate: PlaceDateSettings | null;
    account: boolean;
    locale?: string;
  },
) {
  const bytes = await samplePdf(false);
  const pdf = await PDFDocument.load(bytes);
  const pages = pdf.getPages().map((pdfPage) => {
    const { width, height } = pdfPage.getCropBox();
    return { width, height, rotation: 0 };
  });
  if (options.locale)
    await page.addInitScript((locale) => {
      Object.defineProperty(navigator, "languages", { get: () => [locale] });
    }, options.locale);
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
    if (path === `/api/sign/${token}/signatures`)
      return route.fulfill({ json: [] });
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
          documentName: "Place agreement.pdf",
          pages,
          field: {
            id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
            pageIndex: 0,
            x: 0.1,
            y: 0.45,
            width: 0.3,
            height: 0.08,
          },
          textFields: fields,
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
            authenticatorAvailable: options.account,
            accountSession: options.account,
          },
          consent: SIGNING_CONSENT,
          canUseSavedSignature: options.account,
          canSaveSignature: options.account,
          placeDate: options.placeDate,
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

test("the signing page fills in the saved place with today's date and leaves other fields empty", async ({
  page,
}) => {
  await signingPage(page, {
    placeDate: { place: "Tromsø", dateStyle: "dots" },
    account: true,
  });
  const placeDate = page.getByRole("textbox", {
    name: "Place / date",
    exact: true,
  });
  const date = page.getByRole("textbox", { name: "Dato", exact: true });
  const title = page.getByRole("textbox", { name: "Title", exact: true });
  await expect(placeDate).toHaveValue(`Tromsø, ${dots}`);
  await expect(date).toHaveValue(dots);
  await expect(title).toHaveValue("");
  await expect(
    page.getByText("Suggested by PaperSign. Change it if needed."),
  ).toHaveCount(2);
  // The suggestion is on the page preview before the signer agrees.
  await expect(page.locator(".pdf-overlay")).toContainText(`Tromsø, ${dots}`);
  await capture(page, "signing-page-suggested");

  // The signer's own text replaces the suggestion and the hint goes away.
  await placeDate.fill(`London, ${dots}`);
  await expect(placeDate).toHaveValue(`London, ${dots}`);
  await expect(
    page.getByText("Suggested by PaperSign. Change it if needed."),
  ).toHaveCount(1);
  // A field the signer cleared stays empty.
  await date.fill("");
  await expect(date).toHaveValue("");
  await expect(
    page.getByText("Suggested by PaperSign. Change it if needed."),
  ).toHaveCount(0);
});

test("a signer without an account gets only the date, in the browser's style", async ({
  page,
}) => {
  await signingPage(page, {
    placeDate: null,
    account: false,
    locale: "sv-SE",
  });
  await expect(
    page.getByRole("textbox", { name: "Place / date", exact: true }),
  ).toHaveValue("");
  await expect(
    page.getByRole("textbox", { name: "Dato", exact: true }),
  ).toHaveValue(iso);
  await expect(
    page.getByText("Save your place on the Signatures page"),
  ).toHaveCount(0);
});

test("an account without a saved place is told where to save one", async ({
  page,
}) => {
  await signingPage(page, {
    placeDate: { place: null, dateStyle: "dots" },
    account: true,
  });
  await expect(
    page.getByRole("textbox", { name: "Place / date", exact: true }),
  ).toHaveValue("");
  await expect(
    page.getByRole("textbox", { name: "Dato", exact: true }),
  ).toHaveValue(dots);
  await expect(
    page.getByText(
      "Save your place on the Signatures page, and PaperSign fills this in next time.",
    ),
  ).toHaveCount(1);
});

test("the editor's text tab adds the owner's place and date with one click", async ({
  page,
}) => {
  const fixture = await editorFixture(page);
  // Registered after the fixture, so it answers first. The place arrives with
  // the signed-in user; the editor asks for nothing else.
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        user: {
          id: "mock-owner",
          name: "Editor QA",
          email: "editor@example.invalid",
          role: "user",
          placeDate: { place: "Tromsø", dateStyle: "dots" },
        },
      },
    }),
  );
  await fixture.open();
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page
    .getByRole("button", { name: `Use Tromsø, ${dots}`, exact: true })
    .click();
  await expect(page.getByLabel("Text to add", { exact: true })).toHaveValue(
    `Tromsø, ${dots}`,
  );
  await capture(page, "editor-text-tab");
  expect(fixture.unexpectedWrites).toEqual([]);
});

test("the Signatures page saves the place and date style", async ({ page }) => {
  const writes: unknown[] = [];
  let settings: PlaceDateSettings = { place: null, dateStyle: null };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/place-date" && request.method() === "PUT") {
      const body = request.postDataJSON();
      writes.push(body);
      settings = {
        place: body.place.trim() || null,
        dateStyle: body.dateStyle,
      };
      return route.fulfill({ json: settings });
    }
    if (request.method() !== "GET")
      return route.fulfill({ status: 405, json: { message: "Unexpected" } });
    if (path === "/api/me")
      return route.fulfill({
        json: {
          user: {
            id: "mock-owner",
            name: "Place QA",
            email: "place@example.invalid",
            role: "user",
            placeDate: settings,
          },
        },
      });
    if (path === "/api/signatures") return route.fulfill({ json: [] });
    if (path === "/api/config") return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { message: "Unmocked" } });
  });
  await page.goto("/signatures");
  const panel = page.getByRole("region", { name: "Place and date" });
  await panel.getByLabel("Your place", { exact: true }).fill("Tromsø");
  await panel
    .getByRole("combobox", { name: /^Date style/ })
    .selectOption("dots");
  await expect(panel).toContainText(`Suggested text: Tromsø, ${dots}`);
  await capture(page, "signatures-place-date");
  await panel
    .getByRole("button", { name: "Save place and date", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText("Place and date saved.");
  expect(writes).toEqual([{ place: "Tromsø", dateStyle: "dots" }]);
  await page.reload();
  await expect(
    page
      .getByRole("region", { name: "Place and date" })
      .getByLabel("Your place", { exact: true }),
  ).toHaveValue("Tromsø");
});
