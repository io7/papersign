import { verifyFixtureEmail } from "./helpers/account-security.js";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { localFetch, setLocalClientAddress } from "./helpers/local-http.js";
import { ownerInvitationBody } from "./helpers/owner-signing.js";
import { assertTestMail } from "./helpers/test-mail.js";
import { randomUUID } from "node:crypto";
import { samplePdf } from "./fixtures";

let clientIndex = 1;
setLocalClientAddress("127.0.14.1");
beforeEach(() => setLocalClientAddress(`127.0.14.${++clientIndex}`));

// These integration tests deliberately use the disposable local instance only.
const base = "http://127.0.0.1:3176";
const run = randomUUID();
const email = (label: string) => `place-${label}-${run}@example.invalid`;
let owner = "",
  signer = "",
  outsider = "";

async function request(
  path: string,
  cookie = "",
  method = "GET",
  body?: unknown,
) {
  if (method === "POST") body = await ownerInvitationBody(path, cookie, body);
  const multipart = body instanceof FormData;
  return localFetch(`${base}/api${path}`, {
    method,
    headers: {
      Origin: base,
      "X-PaperSign": "1",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(!multipart && body ? { "Content-Type": "application/json" } : {}),
    },
    body: multipart ? body : body ? JSON.stringify(body) : undefined,
  });
}
async function register(label: string) {
  const secret = `Place-test-${randomUUID()}!`;
  const response = await request("/auth/sign-up/email", "", "POST", {
    name: label,
    email: email(label),
    password: secret,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const created = await response.json();
  await verifyFixtureEmail(created.user.id, email(label));
  const signedIn = await request("/auth/sign-in/email", "", "POST", {
    email: email(label),
    password: secret,
  });
  expect(signedIn.status, await signedIn.clone().text()).toBe(200);
  return signedIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}
async function savePlace(cookie: string, body: unknown) {
  return request("/place-date", cookie, "PUT", body);
}

describe("Saved place and date style", () => {
  beforeAll(async () => {
    await assertTestMail(base);
    owner = await register("owner");
    signer = await register("signer");
    outsider = await register("outsider");
  });

  it("starts empty, needs a session, and saves a trimmed place with a date style", async () => {
    expect((await request("/place-date")).status).toBe(401);
    expect(
      (await savePlace("", { place: "London", dateStyle: "dots" })).status,
    ).toBe(401);
    const empty = await request("/place-date", signer);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ place: null, dateStyle: null });

    const saved = await savePlace(signer, {
      place: "  Tromsø  ",
      dateStyle: "dots",
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toEqual({
      place: "Tromsø",
      dateStyle: "dots",
    });
    expect(await (await request("/place-date", signer)).json()).toEqual({
      place: "Tromsø",
      dateStyle: "dots",
    });
    // The web app reads it with the signed-in user, without a request of its own.
    expect(
      (await (await request("/me", signer)).json()).user.placeDate,
    ).toEqual({ place: "Tromsø", dateStyle: "dots" });
    // Another account is unaffected.
    expect(await (await request("/place-date", outsider)).json()).toEqual({
      place: null,
      dateStyle: null,
    });
  });

  it("refuses places that cannot be printed and unknown date styles", async () => {
    for (const [body, message] of [
      [{ place: "x".repeat(81), dateStyle: "dots" }, "80 characters"],
      [{ place: "Tromsø 🖋", dateStyle: "dots" }, "unsupported characters"],
      [{ place: "Line\nbreak", dateStyle: "dots" }, "single line"],
      [{ place: "London", dateStyle: "us" }, ""],
      [{ place: "London" }, ""],
    ] as const) {
      const response = await savePlace(outsider, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      if (message) expect((await response.json()).message).toContain(message);
    }
    expect(await (await request("/place-date", outsider)).json()).toEqual({
      place: null,
      dateStyle: null,
    });
    // The browser request checks apply as for every other write.
    const crossSite = await localFetch(`${base}/api/place-date`, {
      method: "PUT",
      headers: {
        Origin: "https://example.invalid",
        "X-PaperSign": "1",
        Cookie: outsider,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ place: "London", dateStyle: "dots" }),
    });
    expect(crossSite.status).toBe(403);
  });

  it("offers the place on the signing page only to the invited account", async () => {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(await samplePdf())], {
        type: "application/pdf",
      }),
      "Place agreement.pdf",
    );
    const uploaded = await request("/documents", owner, "POST", form);
    expect(uploaded.status, await uploaded.clone().text()).toBe(201);
    const document = await uploaded.json();
    const invited = await request(
      `/documents/${document.id}/invitations`,
      owner,
      "POST",
      {
        revision: document.revision,
        recipients: [
          {
            name: "Signer",
            email: email("signer"),
            field: {
              id: randomUUID(),
              pageIndex: 0,
              x: 0.1,
              y: 0.68,
              width: 0.3,
              height: 0.08,
            },
            textFields: [
              {
                id: randomUUID(),
                label: "Place / date",
                pageIndex: 0,
                x: 0.1,
                y: 0.79,
                width: 0.7,
                height: 0.05,
                fontSize: 12,
              },
            ],
          },
        ],
      },
    );
    expect(invited.status, await invited.clone().text()).toBe(201);
    const token = (await invited.json())[0].url.split("/").pop();

    const anonymous = await (await request(`/sign/${token}`)).json();
    expect(anonymous.canUseSavedSignature).toBe(false);
    expect(anonymous.placeDate).toBeNull();
    const stranger = await (await request(`/sign/${token}`, outsider)).json();
    expect(stranger.placeDate).toBeNull();
    const own = await (await request(`/sign/${token}`, signer)).json();
    expect(own.canUseSavedSignature).toBe(true);
    expect(own.placeDate).toEqual({
      place: "Tromsø",
      dateStyle: "dots",
    });

    // An empty place clears it; the date style stays.
    const cleared = await savePlace(signer, { place: " ", dateStyle: "iso" });
    expect(await cleared.json()).toEqual({ place: null, dateStyle: "iso" });
    expect(
      (await (await request(`/sign/${token}`, signer)).json()).placeDate,
    ).toEqual({ place: null, dateStyle: "iso" });
  });

  it("lists the saved place in the account index", async () => {
    await savePlace(owner, { place: "Leeds", dateStyle: "long" });
    const index = await request("/account/data-index", owner);
    expect(index.status).toBe(200);
    expect((await index.json()).placeDate).toEqual({
      place: "Leeds",
      dateStyle: "long",
    });
  });
});
