import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import type { DocumentInfo } from "../../shared/types";

// Signing progress and filters in the document list. Every request is
// mocked; the people are made up.
async function capture(page: Page, name: string) {
  const dir = process.env.DOCUMENT_LIST_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
}

const page1 = { width: 595, height: 842, rotation: 0 };
const documentInfo = (
  id: string,
  name: string,
  status: string,
  signing?: DocumentInfo["signing"],
): DocumentInfo => ({
  id: `aaaaaaaa-aaaa-4aaa-8aaa-${id.padStart(12, "0")}`,
  name,
  byteSize: 48_000,
  pages: [page1],
  placements: [],
  status,
  revision: 3,
  createdAt: "2026-12-01T09:00:00.000Z",
  updatedAt: "2026-12-10T09:00:00.000Z",
  ...(signing ? { signing } : {}),
});
const documents = [
  documentInfo("1", "Consulting agreement.pdf", "awaiting", {
    signed: 1,
    total: 2,
    current: { name: "Jordan Lee", expired: false },
  }),
  documentInfo("2", "Lease renewal.pdf", "awaiting", {
    signed: 0,
    total: 3,
    current: { name: "Avery Lindqvist", expired: true },
  }),
  documentInfo("3", "Board minutes.pdf", "completed"),
  documentInfo("4", "Supplier terms.pdf", "draft"),
  documentInfo("5", "Old offer.pdf", "cancelled"),
];

async function documentList(page: Page) {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET")
      return route.fulfill({ status: 405, json: { message: "Unexpected" } });
    if (path === "/api/me")
      return route.fulfill({
        json: {
          user: {
            id: "mock-owner",
            name: "Alex Morgan",
            email: "alex@example.invalid",
            role: "user",
          },
        },
      });
    if (path === "/api/config")
      return route.fulfill({ json: { emailEnabled: true } });
    if (path === "/api/documents") return route.fulfill({ json: documents });
    return route.fulfill({ status: 404, json: { message: "Unmocked" } });
  });
  await page.goto("/documents");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Documents");
}

const row = (page: Page, name: string) =>
  page.getByRole("link", { name: new RegExp(name.replace(".", "\\.")) });

test("waiting documents show how far signing has come and whose turn it is", async ({
  page,
}) => {
  await documentList(page);
  await expect(row(page, "Consulting agreement.pdf")).toContainText(
    "1 of 2 signed",
  );
  await expect(row(page, "Consulting agreement.pdf")).toContainText(
    "Waiting for Jordan Lee",
  );
  await expect(row(page, "Lease renewal.pdf")).toContainText("0 of 3 signed");
  const expired = row(page, "Lease renewal.pdf").getByText(
    "Avery Lindqvist’s link has expired",
  );
  await expect(expired).toBeVisible();
  await expect(expired).toHaveCSS("color", "rgb(161, 47, 49)");
  // Finished and draft documents carry no progress line.
  await expect(row(page, "Board minutes.pdf")).not.toContainText("signed");
  await expect(row(page, "Supplier terms.pdf")).not.toContainText("signed");
  await capture(page, "list-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(row(page, "Consulting agreement.pdf")).toContainText(
    "Waiting for Jordan Lee",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await capture(page, "list-phone");
});

test("the list filters by status and says when a filter is empty", async ({
  page,
}) => {
  await documentList(page);
  const filters = page.getByRole("group", { name: "Show" });
  const button = (label: string) =>
    filters.getByRole("button", { name: new RegExp(`^${label}`) });
  await expect(button("All")).toHaveAttribute("aria-pressed", "true");
  await expect(button("All")).toContainText("5");
  await expect(button("Waiting")).toContainText("2");
  await expect(button("Completed")).toContainText("1");
  await expect(button("Drafts")).toContainText("1");

  await button("Waiting").click();
  await expect(button("Waiting")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".document-row")).toHaveCount(2);
  await button("Completed").click();
  await expect(page.locator(".document-row")).toHaveCount(1);
  await expect(row(page, "Board minutes.pdf")).toBeVisible();
  await button("Drafts").click();
  await expect(row(page, "Supplier terms.pdf")).toBeVisible();
  // Search works inside the chosen filter.
  await page.getByPlaceholder("Find a document").fill("lease");
  await expect(page.getByText("No documents match “lease”.")).toBeVisible();
  await button("All").click();
  await expect(page.locator(".document-row")).toHaveCount(1);
  await expect(row(page, "Lease renewal.pdf")).toBeVisible();
  await capture(page, "list-filtered");
});
