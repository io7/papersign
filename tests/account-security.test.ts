import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import Fastify from "fastify";

const mailbox = vi.hoisted(() => ({
  enabled: true,
  messages: [] as { to: string; subject: string; text: string }[],
}));
vi.mock("../server/mail.js", () => ({
  mailConfigured: () => mailbox.enabled,
  sendSecurityMail: async (message: {
    to: string;
    subject: string;
    text: string;
  }) => {
    mailbox.messages.push(message);
  },
}));
import { auth, REMEMBERED_BROWSER_SECONDS } from "../server/auth.js";
import { config } from "../server/config.js";
import { db, pool } from "../server/db.js";
import {
  passwordAttempts,
  twoFactor,
} from "../server/account-security-schema.js";
import {
  PASSWORD_ATTEMPTS,
  takePasswordAttempt,
} from "../server/password-attempts.js";
import { user, verification } from "../server/schema.js";
import {
  registerAccountSecurityRoutes,
  requireAccountVerification,
  requireAdminMfa,
} from "../server/account-security.js";

const fixtures: string[] = [];
const password = `Account-security-${randomUUID()}!`;
let clientIndex = 0;
class Browser {
  cookies = new Map<string, string>();
  ip = `127.42.10.${++clientIndex}`;
  get cookie() {
    return [...this.cookies]
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
  async request(
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) {
    const response = await auth.handler(
      new Request(
        new URL(
          path.startsWith("http") ? path : `/api/auth${path}`,
          config.APP_URL,
        ),
        {
          method,
          headers: {
            Origin: config.APP_URL,
            Cookie: this.cookie,
            "Content-Type": "application/json",
            "x-papersign-client-ip": this.ip,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
      ),
    );
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : null,
    };
  }
  async session() {
    return (await this.request("/get-session")).body;
  }
}
async function createAccount() {
  const email = `account-security-${randomUUID()}@example.test`;
  const browser = new Browser();
  const created = await browser.request("/sign-up/email", {
    name: "Security test",
    email,
    password,
    callbackURL: `${config.APP_URL}/account`,
  });
  expect(created.status).toBe(200);
  const record = await db.query.user.findFirst({
    where: eq(user.email, email),
  });
  expect(record).toBeTruthy();
  fixtures.push(record!.id);
  const signedIn = await browser.request("/sign-in/email", { email, password });
  expect(signedIn.status).toBe(200);
  return { browser, email, id: record!.id };
}
function emailUrl(email: string, subject: string) {
  const message = mailbox.messages.findLast(
    (item) => item.to === email && item.subject.includes(subject),
  );
  expect(message).toBeTruthy();
  return message!.text.match(/https?:\/\/\S+/)![0];
}
function totp(uri: string) {
  const encoded = new URL(uri).searchParams.get("secret")!;
  let bits = "";
  for (const char of encoded.replace(/=+$/, ""))
    bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
      .indexOf(char.toUpperCase())
      .toString(2)
      .padStart(5, "0");
  const key = Buffer.from(
    bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hash = createHmac("sha1", key).update(counter).digest();
  const offset = hash.at(-1)! & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(
    6,
    "0",
  );
}
async function enroll(browser: Browser) {
  const setup = await browser.request("/two-factor/enable", {
    password,
    method: "totp",
  });
  expect(setup.status).toBe(200);
  expect(setup.body.backupCodes).toHaveLength(10);
  const verified = await browser.request("/two-factor/verify-totp", {
    code: totp(setup.body.totpURI),
  });
  expect(verified.status).toBe(200);
  return setup.body as { totpURI: string; backupCodes: string[] };
}

beforeAll(async () => {
  const url = new URL(config.DATABASE_URL);
  if (url.hostname !== "127.0.0.1" || url.port !== "54376")
    throw new Error(
      "Account security tests require isolated PostgreSQL on 127.0.0.1:54376.",
    );
});
afterAll(async () => {
  if (fixtures.length) {
    await db.delete(verification).where(inArray(verification.value, fixtures));
    await db.delete(user).where(inArray(user.id, fixtures));
  }
  await pool.end();
});

describe("Account verification and recovery", () => {
  it("keeps registration responses generic and binds verification to the mailed account", async () => {
    const account = await createAccount();
    expect((await account.browser.session()).user.emailVerified).toBe(false);
    expect(() => requireAccountVerification({ emailVerified: false })).toThrow(
      "Verify your email",
    );
    const existing = await new Browser().request("/sign-up/email", {
      name: "Security test",
      email: account.email,
      password,
    });
    expect(existing.status).toBe(200);
    expect(existing.body.token).toBeNull();
    const verified = await account.browser.request(
      emailUrl(account.email, "Verify"),
    );
    expect(verified.status).toBe(302);
    expect(verified.headers.get("location")).toBe(`${config.APP_URL}/account`);
    expect((await account.browser.session()).user.emailVerified).toBe(true);
    expect(() =>
      requireAccountVerification({ emailVerified: true }),
    ).not.toThrow();
  });
  it("leaves the address unverified until the link is opened in the account it was sent for", async () => {
    // Anyone can register an address. Its owner receives the link, but does not
    // know the password.
    const account = await createAccount();
    const other = await createAccount();
    const link = emailUrl(account.email, "Verify");
    const token = new URL(link).searchParams.get("token")!;
    const verified = async () =>
      (await account.browser.session()).user.emailVerified;
    for (const visitor of [new Browser(), other.browser]) {
      const opened = await visitor.request(link);
      expect(opened.status).toBe(302);
      expect(opened.headers.get("location")).toBe(
        `${config.APP_URL}/account?verify=${encodeURIComponent(token)}`,
      );
      const direct = await visitor.request(`/verify-email?token=${token}`);
      expect(direct.status).toBe(403);
      expect(direct.body.message).toContain("Sign in to the account");
      expect(await verified()).toBe(false);
    }
    expect((await other.browser.session()).user.emailVerified).toBe(false);
    // What the account page does once the person has signed in.
    const signedIn = new Browser();
    await signedIn.request("/sign-in/email", {
      email: account.email,
      password,
    });
    const finished = await signedIn.request(`/verify-email?token=${token}`);
    expect(finished.status).toBe(200);
    expect(await verified()).toBe(true);
  });
  it("waits for the authenticator before it verifies the address", async () => {
    const account = await createAccount();
    await enroll(account.browser);
    const link = emailUrl(account.email, "Verify");
    const visitor = new Browser();
    const started = await visitor.request("/sign-in/email", {
      email: account.email,
      password,
    });
    expect(started.body.twoFactorRedirect).toBe(true);
    expect((await visitor.request(link)).headers.get("location")).toContain(
      "/account?verify=",
    );
    expect((await account.browser.session()).user.emailVerified).toBe(false);
  });
  it("lets the mailbox owner take over an account that somebody else registered", async () => {
    const account = await createAccount();
    const link = emailUrl(account.email, "Verify");
    const mailboxOwner = new Browser();
    await mailboxOwner.request("/request-password-reset", {
      email: account.email,
      redirectTo: `${config.APP_URL}/reset-password`,
    });
    const reset = await mailboxOwner.request(emailUrl(account.email, "Reset"));
    const nextPassword = `Owner-security-${randomUUID()}!`;
    expect(
      (
        await mailboxOwner.request("/reset-password", {
          token: new URL(reset.headers.get("location")!).searchParams.get(
            "token",
          ),
          newPassword: nextPassword,
        })
      ).status,
    ).toBe(200);
    expect(await account.browser.session()).toBeNull();
    await mailboxOwner.request("/sign-in/email", {
      email: account.email,
      password: nextPassword,
    });
    await mailboxOwner.request(link);
    expect((await mailboxOwner.session()).user.emailVerified).toBe(true);
  });
  it("keeps an account name on one line, with the same answer for a known address", async () => {
    const account = await createAccount();
    const signUp = (email: string, name: string) =>
      new Browser().request("/sign-up/email", { name, email, password });
    const known = await signUp(account.email, "Ada\r\nExample");
    const unknown = await signUp(
      `account-security-${randomUUID()}@example.test`,
      "Ada\r\nExample",
    );
    for (const answer of [known, unknown]) {
      expect(answer.status).toBe(200);
      expect(answer.body.user.name).toBe("Ada Example");
    }
    fixtures.push(unknown.body.user.id);
    for (const name of ["\n", "x".repeat(101)])
      expect((await signUp(account.email, name)).status).toBe(400);
    const updated = await account.browser.request("/update-user", {
      name: "Ada\u2028Accepted by: Nobody",
    });
    expect(updated.status).toBe(200);
    expect((await account.browser.session()).user.name).toBe(
      "Ada Accepted by: Nobody",
    );
    expect(
      (await account.browser.request("/update-user", { name: "\u0085" }))
        .status,
    ).toBe(400);
  });
  it("rejects recovery and verification uniformly when delivery is unavailable", async () => {
    mailbox.enabled = false;
    try {
      const unknown = await new Browser().request("/request-password-reset", {
        email: "unknown@example.test",
      });
      const verify = await new Browser().request("/send-verification-email", {
        email: "unknown@example.test",
      });
      expect(unknown.status).toBe(503);
      expect(verify.status).toBe(503);
      expect(unknown.body.message).toContain("not configured");
    } finally {
      mailbox.enabled = true;
    }
  });
  it("resets through a single-use token, revokes all sessions, and does not disclose unknown accounts", async () => {
    const account = await createAccount();
    const second = new Browser();
    await second.request("/sign-in/email", { email: account.email, password });
    const resetter = new Browser();
    const known = await resetter.request("/request-password-reset", {
      email: account.email,
      redirectTo: `${config.APP_URL}/reset-password`,
    });
    const unknown = await new Browser().request("/request-password-reset", {
      email: `${randomUUID()}@example.test`,
      redirectTo: `${config.APP_URL}/reset-password`,
    });
    expect(known.status).toBe(200);
    expect(unknown.body).toEqual(known.body);
    const link = emailUrl(account.email, "Reset");
    const callback = await resetter.request(link);
    expect(callback.status).toBe(302);
    const token = new URL(callback.headers.get("location")!).searchParams.get(
      "token",
    );
    const nextPassword = `New-security-${randomUUID()}!`;
    expect(
      (
        await resetter.request("/reset-password", {
          token,
          newPassword: nextPassword,
        })
      ).status,
    ).toBe(200);
    expect(await account.browser.session()).toBeNull();
    expect(await second.session()).toBeNull();
    expect(
      (
        await resetter.request("/reset-password", {
          token,
          newPassword: password,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await new Browser().request("/sign-in/email", {
          email: account.email,
          password,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await new Browser().request("/sign-in/email", {
          email: account.email,
          password: nextPassword,
        })
      ).status,
    ).toBe(200);
  });
  it("enforces recovery rate limits before any message is sent", async () => {
    const browser = new Browser();
    for (let i = 0; i < 5; i++)
      expect(
        (
          await browser.request("/request-password-reset", {
            email: "unknown@example.test",
          })
        ).status,
      ).toBe(200);
    expect(
      (
        await browser.request("/request-password-reset", {
          email: "unknown@example.test",
        })
      ).status,
    ).toBe(429);
  });
});

describe("Authenticator protection", () => {
  it("requires verified enrollment, marks only the proved session, and revokes older password-only sessions", async () => {
    const account = await createAccount();
    const oldBrowser = new Browser();
    await oldBrowser.request("/sign-in/email", {
      email: account.email,
      password,
    });
    expect(() =>
      requireAdminMfa({
        user: { twoFactorEnabled: false },
        session: { mfaVerified: false },
      }),
    ).toThrow();
    const setup = await account.browser.request("/two-factor/enable", {
      password,
      method: "totp",
    });
    expect(setup.status).toBe(200);
    expect((await account.browser.session()).user.twoFactorEnabled).toBe(false);
    const code = totp(setup.body.totpURI);
    const bad = `${(Number(code[0]) + 1) % 10}${code.slice(1)}`;
    expect(
      (await account.browser.request("/two-factor/verify-totp", { code: bad }))
        .status,
    ).toBe(401);
    expect(
      (await account.browser.request("/two-factor/verify-totp", { code }))
        .status,
    ).toBe(200);
    const active = await account.browser.session();
    expect(active.user.twoFactorEnabled).toBe(true);
    expect(active.session.mfaVerified).toBe(true);
    expect(() => requireAdminMfa(active)).not.toThrow();
    expect(await oldBrowser.session()).toBeNull();
    const [record] = await db
      .select()
      .from(twoFactor)
      .where(eq(twoFactor.userId, account.id));
    expect(record.secret).not.toContain(
      new URL(setup.body.totpURI).searchParams.get("secret"),
    );
    expect(record.backupCodes).not.toContain(setup.body.backupCodes[0]);
  });
  it("requires MFA on fresh login and consumes recovery codes once", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    const login = new Browser();
    expect(
      (
        await login.request("/sign-in/email", {
          email: account.email,
          password,
        })
      ).body.twoFactorRedirect,
    ).toBe(true);
    expect(await login.session()).toBeNull();
    // A recovery code cannot remember the browser.
    expect(
      (
        await login.request("/two-factor/verify-backup-code", {
          code: setup.backupCodes[0],
          trustDevice: true,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await login.request("/two-factor/verify-backup-code", {
          code: setup.backupCodes[0],
        })
      ).status,
    ).toBe(200);
    expect((await login.session()).session.mfaVerified).toBe(true);
    const replay = new Browser();
    await replay.request("/sign-in/email", { email: account.email, password });
    expect(
      (
        await replay.request("/two-factor/verify-backup-code", {
          code: setup.backupCodes[0],
        })
      ).status,
    ).not.toBe(200);
  });
  it("keeps MFA enabled and invalidates pending login challenges after password recovery", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    const pending = new Browser();
    expect(
      (
        await pending.request("/sign-in/email", {
          email: account.email,
          password,
        })
      ).body.twoFactorRedirect,
    ).toBe(true);
    const resetter = new Browser();
    await resetter.request("/request-password-reset", {
      email: account.email,
      redirectTo: `${config.APP_URL}/reset-password`,
    });
    const callback = await resetter.request(emailUrl(account.email, "Reset"));
    const token = new URL(callback.headers.get("location")!).searchParams.get(
      "token",
    );
    const nextPassword = `Recovered-${randomUUID()}!`;
    expect(
      (
        await resetter.request("/reset-password", {
          token,
          newPassword: nextPassword,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await pending.request("/two-factor/verify-totp", {
          code: totp(setup.totpURI),
        })
      ).status,
    ).toBe(401);
    const fresh = new Browser();
    expect(
      (
        await fresh.request("/sign-in/email", {
          email: account.email,
          password: nextPassword,
        })
      ).body.twoFactorRedirect,
    ).toBe(true);
    expect(
      (
        await fresh.request("/two-factor/verify-totp", {
          code: totp(setup.totpURI),
        })
      ).status,
    ).toBe(200);
    expect((await fresh.session()).user.twoFactorEnabled).toBe(true);
  });
  it("does not allow an Admin to disable MFA", async () => {
    const account = await createAccount();
    await enroll(account.browser);
    await db.update(user).set({ role: "admin" }).where(eq(user.id, account.id));
    expect(
      (await account.browser.request("/two-factor/disable", { password }))
        .status,
    ).toBe(403);
    expect((await account.browser.session()).user.twoFactorEnabled).toBe(true);
  });
});

async function rememberedLogin(email: string, uri: string) {
  const browser = new Browser();
  expect(
    (await browser.request("/sign-in/email", { email, password })).body
      .twoFactorRedirect,
  ).toBe(true);
  expect(
    (
      await browser.request("/two-factor/verify-totp", {
        code: totp(uri),
        trustDevice: true,
      })
    ).status,
  ).toBe(200);
  return browser;
}
describe("Remembered browsers", () => {
  const rememberedRows = (userId: string) =>
    db
      .select()
      .from(verification)
      .where(
        and(
          eq(verification.value, userId),
          like(verification.identifier, "trust-device-%"),
        ),
      );
  it("skips the code for 7 days from the first code, without Admin access", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    const browser = await rememberedLogin(account.email, setup.totpURI);
    expect((await browser.session()).session.mfaVerified).toBe(true);
    const [first] = await rememberedRows(account.id);
    const days =
      (first.expiresAt.getTime() - first.createdAt.getTime()) / 86_400_000;
    expect(days).toBeCloseTo(REMEMBERED_BROWSER_SECONDS / 86_400, 2);
    expect((await browser.request("/sign-out", {})).status).toBe(200);
    const again = await browser.request("/sign-in/email", {
      email: account.email,
      password,
    });
    expect(again.status).toBe(200);
    expect(again.body.twoFactorRedirect).toBeFalsy();
    const active = await browser.session();
    expect(active.user.id).toBe(account.id);
    // Remembered, not confirmed: Admin still needs a fresh code.
    expect(active.session.mfaVerified).toBe(false);
    expect(() => requireAdminMfa(active)).toThrow();
    // Better Auth replaced the record; the expiry stays the first one.
    const renewed = await rememberedRows(account.id);
    expect(renewed).toHaveLength(1);
    expect(renewed[0].identifier).not.toBe(first.identifier);
    expect(renewed[0].expiresAt.getTime()).toBe(first.expiresAt.getTime());
    // Once the 7 days are over, the code is asked for again.
    await db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(verification.id, renewed[0].id));
    await browser.request("/sign-out", {});
    expect(
      (
        await browser.request("/sign-in/email", {
          email: account.email,
          password,
        })
      ).body.twoFactorRedirect,
    ).toBe(true);
  });
  it("keeps remembered sessions when a code is used elsewhere, and forgets them on request", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    const remembered = await rememberedLogin(account.email, setup.totpURI);
    await remembered.request("/sign-out", {});
    await remembered.request("/sign-in/email", {
      email: account.email,
      password,
    });
    expect((await remembered.session()).session.mfaVerified).toBe(false);
    const elsewhere = new Browser();
    await elsewhere.request("/sign-in/email", {
      email: account.email,
      password,
    });
    expect(
      (
        await elsewhere.request("/two-factor/verify-totp", {
          code: totp(setup.totpURI),
        })
      ).status,
    ).toBe(200);
    expect(await remembered.session()).toBeTruthy();
    const app = Fastify();
    await registerAccountSecurityRoutes(app);
    try {
      const settings = await app.inject({
        url: "/api/account/security",
        headers: { cookie: account.browser.cookie },
      });
      expect(settings.json().rememberedBrowsers).toBe(1);
      const forgotten = await app.inject({
        url: "/api/account/remembered-browsers/forget",
        method: "POST",
        headers: { cookie: account.browser.cookie },
      });
      expect(forgotten.json().forgotten).toBe(1);
    } finally {
      await app.close();
    }
    expect(await rememberedRows(account.id)).toHaveLength(0);
    await remembered.request("/sign-out", {});
    expect(
      (
        await remembered.request("/sign-in/email", {
          email: account.email,
          password,
        })
      ).body.twoFactorRedirect,
    ).toBe(true);
  });
  it("forgets every remembered browser when the authenticator is turned off", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    await rememberedLogin(account.email, setup.totpURI);
    await rememberedLogin(account.email, setup.totpURI);
    expect(await rememberedRows(account.id)).toHaveLength(2);
    expect(
      (await account.browser.request("/two-factor/disable", { password }))
        .status,
    ).toBe(200);
    expect(await rememberedRows(account.id)).toHaveLength(0);
  });
});

describe("Limits on guessing", () => {
  const wrong = (code: string) =>
    String((Number(code) + 500_000) % 1_000_000).padStart(6, "0");
  /** Signs in from its own network address, so that only the stored count can refuse it. */
  const signIn = (email: string, word: string) =>
    new Browser().request("/sign-in/email", { email, password: word });
  it("counts passwords per account, wherever they come from, and answers the same for an unknown address", async () => {
    const account = await createAccount();
    const unknown = `nobody-${randomUUID()}@example.test`;
    for (const email of [account.email, unknown]) {
      const answers = [];
      for (let i = 0; i < PASSWORD_ATTEMPTS; i++)
        answers.push((await signIn(email, "not-the-password")).status);
      expect(new Set(answers)).toEqual(new Set([401]));
    }
    const refused = await signIn(account.email.toUpperCase(), password);
    expect(refused.status).toBe(429);
    expect(refused.body).toEqual((await signIn(unknown, password)).body);
    // Stored, without the address.
    const rows = await db.select().from(passwordAttempts);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(rows)).not.toContain("@");
    // The wait is over.
    await db
      .update(passwordAttempts)
      .set({ expiresAt: new Date(Date.now() - 1_000) });
    expect((await signIn(account.email, password)).status).toBe(200);
  });
  it("gives parallel requests no extra passwords", async () => {
    const account = await createAccount();
    const answers = await Promise.all(
      Array.from({ length: PASSWORD_ATTEMPTS + 6 }, () =>
        signIn(account.email, "not-the-password"),
      ),
    );
    expect(answers.filter((item) => item.status === 429)).toHaveLength(6);
  });
  it("starts again after the right password and after a password reset", async () => {
    const account = await createAccount();
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < PASSWORD_ATTEMPTS - 1; i++)
        await signIn(account.email, "not-the-password");
      expect((await signIn(account.email, password)).status).toBe(200);
    }
    for (let i = 0; i < PASSWORD_ATTEMPTS; i++)
      await signIn(account.email, "not-the-password");
    const resetter = new Browser();
    await resetter.request("/request-password-reset", {
      email: account.email,
      redirectTo: `${config.APP_URL}/reset-password`,
    });
    const callback = await resetter.request(emailUrl(account.email, "Reset"));
    const token = new URL(callback.headers.get("location")!).searchParams.get(
      "token",
    );
    const newPassword = `After-the-wait-${randomUUID()}!`;
    expect(
      (await resetter.request("/reset-password", { token, newPassword }))
        .status,
    ).toBe(200);
    expect((await signIn(account.email, newPassword)).status).toBe(200);
  });
  it("does not start again after a request that Better Auth refuses", async () => {
    const account = await createAccount();
    const attempt = (body: object) =>
      new Browser().request("/sign-in/email", {
        email: account.email,
        password: "Wrong-password-1!",
        ...body,
      });
    for (let i = 0; i < 5; i++) await attempt({});
    expect((await attempt({ rememberMe: "x" })).status).toBe(400);
    for (let i = 0; i < 4; i++) expect((await attempt({})).status).toBe(401);
    expect((await attempt({})).status).toBe(429);
  });
  it("waits 15 minutes from the last attempt", async () => {
    const check = { email: `${randomUUID()}@example.test` };
    for (let i = 0; i < 9; i++) await takePasswordAttempt(check);
    const row = eq(
      passwordAttempts.addressHash,
      createHash("sha256")
        .update(JSON.stringify([check.email, ""]))
        .digest("hex"),
    );
    await db
      .update(passwordAttempts)
      .set({
        expiresAt: sql`${passwordAttempts.expiresAt} - interval '14 minutes'`,
      })
      .where(row);
    expect(await takePasswordAttempt(check)).toBe(true);
    expect(await takePasswordAttempt(check)).toBe(false);
    const [{ left }] = await db
      .select({
        left: sql<number>`extract(epoch from ${passwordAttempts.expiresAt} - now())::int`,
      })
      .from(passwordAttempts)
      .where(row);
    expect(left).toBeGreaterThan(14 * 60);
  });
  it("does not let somebody else's wrong passwords keep out a remembered browser", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    const own = await rememberedLogin(account.email, setup.totpURI);
    await own.request("/sign-out", {});
    const stranger = await createAccount();
    const strangerSetup = await enroll(stranger.browser);
    const other = await rememberedLogin(stranger.email, strangerSetup.totpURI);
    await other.request("/sign-out", {});
    for (let i = 0; i < PASSWORD_ATTEMPTS; i++)
      await signIn(account.email, "not-the-password");
    const body = { email: account.email, password };
    expect((await new Browser().request("/sign-in/email", body)).status).toBe(
      429,
    );
    // A browser that another account remembers gets no count of its own.
    expect((await other.request("/sign-in/email", body)).status).toBe(429);
    expect((await own.request("/sign-in/email", body)).status).toBe(200);
  });
  it("counts the current password in a session as well", async () => {
    const account = await createAccount();
    const answers = [];
    for (let i = 0; i < PASSWORD_ATTEMPTS + 1; i++) {
      // Another network address each time: those have a limit of their own.
      account.browser.ip = `127.42.12.${++clientIndex}`;
      answers.push(
        (
          await account.browser.request("/change-password", {
            currentPassword: "not-the-password",
            newPassword: `Never-set-${randomUUID()}!`,
          })
        ).status,
      );
    }
    expect(answers.at(-2)).toBe(400);
    expect(answers.at(-1)).toBe(429);
  });
  it("asks a remembered session for a code before the password can change", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    const browser = await rememberedLogin(account.email, setup.totpURI);
    await browser.request("/sign-out", {});
    await browser.request("/sign-in/email", { email: account.email, password });
    const newPassword = `Changed-${randomUUID()}!`;
    const change = () =>
      browser.request("/change-password", {
        currentPassword: password,
        newPassword,
      });
    expect((await change()).status).toBe(403);
    expect((await signIn(account.email, password)).status).toBe(200);
    await browser.request("/two-factor/verify-totp", {
      code: totp(setup.totpURI),
    });
    expect((await change()).status).toBe(200);
    expect((await signIn(account.email, newPassword)).status).toBe(200);
  });
  it("ends a session after five wrong codes in it, and locks the account after ten", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    const browser = await rememberedLogin(account.email, setup.totpURI);
    const again = async () => {
      browser.ip = `127.42.11.${++clientIndex}`;
      await browser.request("/sign-out", {});
      await browser.request("/sign-in/email", {
        email: account.email,
        password,
      });
      expect(await browser.session()).toBeTruthy();
    };
    const enter = (code: string) =>
      browser.request("/two-factor/verify-totp", { code });
    await again();
    for (let i = 0; i < 4; i++)
      expect((await enter(wrong(totp(setup.totpURI)))).status).toBe(401);
    expect(await browser.session()).toBeTruthy();
    // The right code clears the count.
    expect((await enter(totp(setup.totpURI))).status).toBe(200);
    for (let i = 0; i < 5; i++) await enter(wrong(totp(setup.totpURI)));
    expect(await browser.session()).toBeNull();
    // A new session has five of its own.
    await again();
    for (let i = 0; i < 4; i++) {
      expect((await enter(wrong(totp(setup.totpURI)))).status).toBe(401);
      expect(await browser.session()).toBeTruthy();
    }
    await enter(wrong(totp(setup.totpURI)));
    expect(await browser.session()).toBeNull();
    await again();
    // The account waits now. What is entered meanwhile costs the session nothing.
    const waiting = await Promise.all(
      Array.from({ length: 6 }, () => enter(totp(setup.totpURI))),
    );
    expect(new Set(waiting.map((r) => r.status))).toEqual(new Set([429]));
    // The wait is over.
    await db
      .update(twoFactor)
      .set({ lockedUntil: new Date(Date.now() - 1_000) })
      .where(eq(twoFactor.userId, account.id));
    expect((await enter(totp(setup.totpURI))).status).toBe(200);
    const [row] = await db
      .select()
      .from(twoFactor)
      .where(eq(twoFactor.userId, account.id));
    expect(row).toMatchObject({
      failedVerificationCount: 0,
      lockedUntil: null,
    });
  });
  it("checks no more than five codes of a session that come at once", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    const browser = await rememberedLogin(account.email, setup.totpURI);
    browser.ip = `127.42.11.${++clientIndex}`;
    await browser.request("/sign-out", {});
    await browser.request("/sign-in/email", { email: account.email, password });
    const answers = await Promise.all(
      Array.from({ length: 8 }, () =>
        browser.request("/two-factor/verify-totp", {
          code: wrong(totp(setup.totpURI)),
        }),
      ),
    );
    // Others are refused, or find the session gone already.
    expect(answers.filter((r) => r.body?.code === "INVALID_CODE")).toHaveLength(
      5,
    );
    expect(await browser.session()).toBeNull();
    const [row] = await db
      .select()
      .from(twoFactor)
      .where(eq(twoFactor.userId, account.id));
    expect(row).toMatchObject({ failedVerificationCount: 5 });
  });
  it("keeps what confirmed a session: a recovery code is not the authenticator", async () => {
    const account = await createAccount();
    const setup = await enroll(account.browser);
    expect((await account.browser.session()).session.mfaMethod).toBe(
      "authenticator",
    );
    const browser = new Browser();
    await browser.request("/sign-in/email", { email: account.email, password });
    const recover = (code: string) =>
      browser.request("/two-factor/verify-backup-code", { code });
    expect((await recover(setup.backupCodes[0])).status).toBe(200);
    expect((await browser.session()).session).toMatchObject({
      mfaVerified: true,
      mfaMethod: "recovery-code",
    });
    await browser.request("/two-factor/verify-totp", {
      code: totp(setup.totpURI),
    });
    expect((await browser.session()).session.mfaMethod).toBe("authenticator");
    expect((await recover(setup.backupCodes[1])).status).toBe(200);
    expect((await browser.session()).session.mfaMethod).toBe("authenticator");
  });
});

describe("Private security settings", () => {
  it("lists no bearer tokens and revokes only the signed-in user's sessions", async () => {
    const a = await createAccount(),
      b = await createAccount();
    const other = new Browser();
    await other.request("/sign-in/email", { email: a.email, password });
    const app = Fastify();
    await registerAccountSecurityRoutes(app);
    try {
      expect(
        (await app.inject({ url: "/api/account/security" })).statusCode,
      ).toBe(401);
      const settings = await app.inject({
        url: "/api/account/security",
        headers: { cookie: a.browser.cookie },
      });
      const parsed = settings.json();
      expect(parsed.sessions).toHaveLength(2);
      expect(
        parsed.sessions.filter((item: { current: boolean }) => item.current),
      ).toHaveLength(1);
      expect(settings.body).not.toContain('"token"');
      const victim = await b.browser.session();
      await app.inject({
        url: `/api/account/sessions/${victim.session.id}/revoke`,
        method: "POST",
        headers: { cookie: a.browser.cookie },
      });
      expect(await b.browser.session()).toBeTruthy();
      await app.inject({
        url: "/api/account/sessions/revoke-others",
        method: "POST",
        headers: { cookie: a.browser.cookie },
      });
      expect(await other.session()).toBeNull();
      expect(await a.browser.session()).toBeTruthy();
    } finally {
      await app.close();
    }
  });
});
