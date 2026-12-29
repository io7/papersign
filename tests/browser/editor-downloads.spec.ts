import { test, expect, type Page } from "@playwright/test";
import type { DocumentInfo } from "../../shared/types";
import {
  editorDocumentId,
  editorFixture,
  editorPlacementId,
} from "../helpers/editor-fixture";
import { declareTermsComplete } from "../helpers/owner-signing.js";

// The download section of one editor that stays open while the document moves
// on. The API is a local fixture.
const documentPath = `**/api/documents/${editorDocumentId}`;
const exportId = "44444444-4444-4444-8444-444444444444";
const SEAL_TEXT = "organization certificate seal";

const text = (value: string) => ({
  id: editorPlacementId,
  kind: "text" as const,
  text: value,
  fontSize: 12,
  pageIndex: 0,
  x: 0.1,
  y: 0.2,
  width: 0.3,
  height: 0.05,
});
/** Exports are ready at once, for the revision that was asked for. */
async function serveExports(page: Page) {
  let revision = 0;
  const info = () => ({
    json: {
      id: exportId,
      revision,
      state: "ready",
      rasterize: false,
      error: null,
      sealPolicyId: "",
      seal: null,
      signed: false,
    },
  });
  await page.route(`${documentPath}/exports`, (route) => {
    revision = route.request().postDataJSON().revision;
    return route.fulfill({ status: 202, ...info() });
  });
  await page.route(`**/api/exports/${exportId}`, (route) =>
    route.fulfill(info()),
  );
}
async function serveRecord(page: Page, sealed: boolean) {
  await page.route(`${documentPath}/record`, (route) =>
    route.fulfill({
      json: {
        state: "ready",
        evidenceComplete: true,
        receipt: { manifestSha256: "0".repeat(64) },
        timestamp: { state: "unavailable" },
        sealed,
      },
    }),
  );
}
const draftDownload = (page: Page) =>
  page.getByRole("link", { name: "Download PDF", exact: true });
const completedDownload = (page: Page) =>
  page.getByRole("link", { name: "Download completed PDF", exact: true });

/** Shows the document as completed by the signers, from now on. */
async function complete(page: Page, document: DocumentInfo, sealed: boolean) {
  await serveRecord(page, sealed);
  await page.route(documentPath, (route) =>
    route.fulfill({
      json: { ...document, status: "completed", revision: 3 },
    }),
  );
}

test("a download of the draft goes away when the open document is completed", async ({
  page,
}) => {
  const fixture = await editorFixture(page, {
    placements: [text("Oslo")],
    invitationEmail: "sent",
  });
  await serveExports(page);
  await fixture.open();
  await page.getByRole("button", { name: "Prepare download" }).click();
  await expect(draftDownload(page)).toBeVisible();
  await expect(page.getByText(SEAL_TEXT)).toHaveCount(0);

  await page
    .getByRole("button", { name: "Invite to sign", exact: true })
    .click();
  await page
    .getByLabel("Recipient name", { exact: true })
    .fill("Avery Example");
  await page
    .getByLabel("Recipient email", { exact: true })
    .fill("avery@example.invalid");
  await page
    .getByRole("button", { name: "Add signing field", exact: true })
    .click();
  await declareTermsComplete(page, { email: false });
  await page
    .getByRole("button", { name: "Create signing links", exact: true })
    .click();
  const refresh = page.getByRole("button", { name: "Refresh status" });
  await expect(refresh).toBeVisible();
  await complete(page, fixture.document, true);
  await refresh.click();
  await expect(completedDownload(page)).toBeVisible();
  await expect(draftDownload(page)).toHaveCount(0);
  await expect(page.getByText(SEAL_TEXT)).toBeVisible();
  expect(fixture.unexpectedWrites).toEqual([]);
});

test("a download of the draft goes away when the draft is changed", async ({
  page,
}) => {
  const fixture = await editorFixture(page, { placements: [text("Oslo")] });
  await serveExports(page);
  await fixture.open();
  await page.getByRole("button", { name: "Prepare download" }).click();
  await expect(draftDownload(page)).toBeVisible();
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page.getByLabel("Text to add").fill("Bergen");
  await page.getByRole("button", { name: "Add text to page" }).click();
  await expect(draftDownload(page)).toHaveCount(0);
  await expect(page.getByText("ready to download")).toHaveCount(0);
  await page.getByRole("button", { name: "Prepare download" }).click();
  await expect(draftDownload(page)).toBeVisible();
  expect(fixture.saves).toHaveLength(1);
});

test("the seal is mentioned only when the completed PDF has it", async ({
  page,
}) => {
  const fixture = await editorFixture(page, { placements: [text("Oslo")] });
  // Sealing is on now, but this document was completed before that.
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: {
        registrationEnabled: true,
        emailEnabled: false,
        certificateSealingEnabled: true,
      },
    }),
  );
  await complete(page, fixture.document, false);
  await fixture.open();
  await expect(completedDownload(page)).toBeVisible();
  await expect(page.getByText(SEAL_TEXT)).toHaveCount(0);
});
