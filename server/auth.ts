import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { APIError, isAPIError, createAuthMiddleware } from "better-auth/api";
import { twoFactor as twoFactorPlugin } from "better-auth/plugins";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { and, eq, gt, gte, isNull, like, lte, ne, or, sql } from "drizzle-orm";
import { db } from "./db.js";
import * as schema from "./schema.js";
import { twoFactor } from "./account-security-schema.js";
import { config } from "./config.js";
import { mailConfigured, sendSecurityMail } from "./mail.js";
import { reportError } from "./alerts.js";
import { emailHtml, type EmailDesign } from "./email-design.js";
import { personName } from "./single-line.js";
import {
  clearPasswordAttempts,
  PASSWORD_WAIT_MINUTES,
  type PasswordCheck,
  takePasswordAttempt,
} from "./password-attempts.js";

const AUTHENTICATOR_PATH = "/two-factor/verify-totp";
const verifiedFactorPaths = new Set([
  AUTHENTICATOR_PATH,
  "/two-factor/verify-backup-code",
]);
/** How a session was confirmed. A recovery code is no proof of the authenticator. */
const factorMethod = (path: string) =>
  path === AUTHENTICATOR_PATH ? "authenticator" : "recovery-code";
const sensitiveFactorPaths = new Set([
  "/change-password",
  "/two-factor/disable",
  "/two-factor/get-totp-uri",
  "/two-factor/generate-backup-codes",
]);

/**
 * "Remember this browser": the authenticator code is skipped at sign-in for 7
 * days, counted from the code that remembered the browser. Better Auth would
 * renew the 7 days at every sign-in; rememberedBrowserLimit keeps the first
 * expiry. A sign-in this way is not marked mfaVerified, so Admin and security
 * changes still ask for a fresh code.
 */
export const REMEMBERED_BROWSER_SECONDS = 7 * 24 * 60 * 60;
const REMEMBERED_BROWSER_PREFIX = "trust-device-";
const rememberedBrowserRows = (userId: string) =>
  and(
    eq(schema.verification.value, userId),
    like(schema.verification.identifier, `${REMEMBERED_BROWSER_PREFIX}%`),
  );
export async function forgetRememberedBrowsers(userId: string) {
  const removed = await db
    .delete(schema.verification)
    .where(rememberedBrowserRows(userId))
    .returning({ id: schema.verification.id });
  return removed.length;
}
export async function rememberedBrowserCount(userId: string) {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.verification)
    .where(
      and(
        rememberedBrowserRows(userId),
        gt(schema.verification.expiresAt, new Date()),
      ),
    );
  return row?.count ?? 0;
}
// Requests that check a password, and where in the body it is.
const passwordFields = new Map([
  ["/sign-in/email", "password"],
  ["/change-password", "currentPassword"],
  ["/verify-password", "password"],
  ["/two-factor/enable", "password"],
  ["/two-factor/disable", "password"],
  ["/two-factor/get-totp-uri", "password"],
  ["/two-factor/generate-backup-codes", "password"],
]);
// Whose password a request checks, kept until the answer is known.
const passwordChecks = new WeakMap<object, PasswordCheck>();
/** The remembered browser in this signed cookie, if this account remembers it. */
async function rememberedBrowser(
  email: string,
  cookie?: string | false | null,
) {
  const identifier = cookie ? cookie.split("!")[1] : undefined;
  if (!identifier?.startsWith(REMEMBERED_BROWSER_PREFIX)) return;
  const [row] = await db
    .select({ identifier: schema.verification.identifier })
    .from(schema.verification)
    .innerJoin(schema.user, eq(schema.user.id, schema.verification.value))
    .where(
      and(
        eq(schema.verification.identifier, identifier),
        gt(schema.verification.expiresAt, new Date()),
        eq(schema.user.email, email.trim().toLowerCase()),
      ),
    )
    .limit(1);
  return row?.identifier;
}

// Better Auth counts wrong codes at sign-in only. These are the same limits for
// a code that is entered in a session that already exists.
const CODES_PER_SESSION = 5;
const CODES_BEFORE_LOCK = 10;
const CODE_LOCK_MINUTES = 15;
const sessionCodes = new WeakMap<object, { token: string; last: boolean }>();
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Counts a code for the account. False means the account has to wait. */
async function takeCodeAttempt(tx: Transaction, userId: string) {
  const tries = sql`case when ${twoFactor.lockedUntil} <= now() then 1 else ${twoFactor.failedVerificationCount} + 1 end`;
  const [row] = await tx
    .update(twoFactor)
    .set({
      failedVerificationCount: tries,
      lockedUntil: sql`case when ${tries} >= ${CODES_BEFORE_LOCK} then now() + ${CODE_LOCK_MINUTES} * interval '1 minute' end`,
    })
    .where(
      and(
        eq(twoFactor.userId, userId),
        or(
          isNull(twoFactor.lockedUntil),
          lte(twoFactor.lockedUntil, sql`now()`),
        ),
      ),
    )
    .returning({ id: twoFactor.id });
  return Boolean(row);
}
/**
 * Counts a code for its session and its account before it is checked. The row
 * of the session is locked meanwhile, so requests in parallel take turns, and a
 * code that one of the two refuses is not counted at all.
 */
const takeSessionCode = (token: string, userId: string) =>
  db.transaction(async (tx) => {
    const [row] = await tx
      .select({ tries: schema.session.codeAttempts })
      .from(schema.session)
      .where(eq(schema.session.token, token))
      .for("update");
    if (!row || row.tries >= CODES_PER_SESSION) return "session used up";
    if (!(await takeCodeAttempt(tx, userId))) return "account waits";
    const tries = row.tries + 1;
    await tx
      .update(schema.session)
      .set({ codeAttempts: tries })
      .where(eq(schema.session.token, token));
    return { last: tries === CODES_PER_SESSION };
  });
const signInStarts = new WeakMap<object, { startedAt: Date; until?: Date }>();
// Requests that confirm a newly set-up authenticator.
const enrollments = new WeakSet<object>();
function rememberedBrowserLimit() {
  const signIn = (ctx: { path?: string }) => ctx.path === "/sign-in/email";
  return {
    id: "papersign-remembered-browser-limit",
    hooks: {
      // Registered after the two-factor plugin, so these run around its own
      // sign-in hook, which replaces the remembered-browser record.
      before: [
        {
          matcher: signIn,
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const cookie = ctx.context.createAuthCookie("trust_device", {
              maxAge: REMEMBERED_BROWSER_SECONDS,
            });
            const value = await ctx.getSignedCookie(
              cookie.name,
              ctx.context.secret,
            );
            const identifier = value ? value.split("!")[1] : undefined;
            const record = identifier
              ? await ctx.context.internalAdapter.findVerificationValue(
                  identifier,
                )
              : null;
            signInStarts.set(ctx.request, {
              startedAt: new Date(),
              until: record?.expiresAt,
            });
          }),
        },
      ],
      after: [
        {
          matcher: signIn,
          handler: createAuthMiddleware(async (ctx) => {
            const userId = ctx.context.newSession?.user.id;
            if (!userId) return;
            const start = ctx.request
              ? signInStarts.get(ctx.request)
              : undefined;
            const since = new Date(
              (start?.startedAt.getTime() ?? Date.now() - 60_000) - 1_000,
            );
            const renewed = and(
              rememberedBrowserRows(userId),
              gte(schema.verification.createdAt, since),
            );
            // Keep the original expiry. Without it, fail closed: the next
            // sign-in asks for the authenticator code again.
            if (start?.until)
              await db
                .update(schema.verification)
                .set({
                  expiresAt: sql`least(${schema.verification.expiresAt}, ${start.until})`,
                })
                .where(renewed);
            else await db.delete(schema.verification).where(renewed);
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

// Keep known and unknown account responses indistinguishable, including SMTP
// failures. Operators monitor delivery failures without logging tokens/bodies.
async function accountMail(
  to: string,
  subject: string,
  text: string,
  design: EmailDesign,
) {
  try {
    await sendSecurityMail({
      to,
      subject,
      text,
      html: emailHtml(text, design),
      label: "Account email",
    });
  } catch {
    console.error("PaperSign account email delivery failed.");
  }
}
async function signedInEmail(headers: Headers): Promise<string | undefined> {
  const active = await auth.api.getSession({
    headers,
    query: { disableRefresh: true },
  });
  return active?.user.email;
}
/**
 * Anyone can register an address that is not theirs, and Better Auth verifies
 * the account that holds the address, whoever opens the mailed link. A verified
 * address counts as proof of the mailbox when somebody signs, so the link only
 * works for a person who is signed in to that account. Others go to the account
 * page, which asks them to sign in and then finishes with the same token.
 */
async function requireSignedInAccount(
  account: { email: string },
  request?: Request,
) {
  if (request && (await signedInEmail(request.headers)) === account.email)
    return;
  const link = request && new URL(request.url).searchParams;
  if (link?.has("callbackURL"))
    throw new APIError("FOUND", undefined, {
      location: `${config.APP_URL}/account?verify=${encodeURIComponent(link.get("token") ?? "")}`,
    });
  throw new APIError("FORBIDDEN", {
    message:
      "Sign in to the account that this link was sent for, then open the link again.",
  });
}
// Better Auth's own messages can hold token values, so alerts name only the
// error type.
function authFailed(error?: unknown) {
  console.error("PaperSign authentication request failed.");
  void reportError(
    "auth_failed",
    "A sign-in or account request failed on the server",
    { errorType: error instanceof Error ? error.name : undefined },
  );
}
export const auth = betterAuth({
  appName: "PaperSign",
  // Better Auth may otherwise log a database exception containing token values.
  logger: {
    level: "error",
    log: () => authFailed(),
  },
  database: drizzleAdapter(db, {
    provider: "pg",
    transaction: true,
    schema: { ...schema, twoFactor },
  }),
  onAPIError: {
    onError: (error) => {
      if (
        !(error instanceof APIError) ||
        error.status === "INTERNAL_SERVER_ERROR"
      )
        authFailed(error);
    },
  },
  secret: config.BETTER_AUTH_SECRET,
  baseURL: config.APP_URL,
  trustedOrigins: [config.APP_URL],
  plugins: [
    twoFactorPlugin({
      issuer: "PaperSign",
      twoFactorCookieMaxAge: 300,
      trustDeviceMaxAge: REMEMBERED_BROWSER_SECONDS,
    }),
    rememberedBrowserLimit(),
  ],
  user: {
    additionalFields: {
      role: {
        type: "string",
        required: true,
        defaultValue: "user",
        input: false,
      },
    },
  },
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    disableSignUp: config.REGISTRATION_ENABLED !== "true",
    autoSignIn: false,
    resetPasswordTokenExpiresIn: 30 * 60,
    revokeSessionsOnPasswordReset: true,
    onPasswordReset: async ({ user }) => {
      // A pending second-factor challenge issued before the password reset must
      // not become a fresh authenticated session afterwards.
      await db
        .delete(schema.verification)
        .where(eq(schema.verification.value, user.id));
      await clearPasswordAttempts({ email: user.email });
    },
    sendResetPassword: async ({ user, url }) => {
      void accountMail(
        user.email,
        "Reset your PaperSign password",
        `A password reset was requested for your PaperSign account.\n\nChoose a new password using this link within 30 minutes:\n${url}\n\nAll existing sessions will be signed out when you reset your password. Your authenticator remains enabled.\n\nIf you did not request this, ignore this email.\n\nPaperSign`,
        {
          heading: "Reset your password",
          preview:
            "Choose a new PaperSign password. This link expires in 30 minutes.",
          action: { label: "Reset password", url },
        },
      );
    },
  },
  emailVerification: {
    sendOnSignUp: mailConfigured(),
    sendOnSignIn: false,
    autoSignInAfterVerification: false,
    expiresIn: 60 * 60,
    beforeEmailVerification: requireSignedInAccount,
    sendVerificationEmail: async ({ user, url }) => {
      void accountMail(
        user.email,
        "Verify your PaperSign email address",
        `Confirm that this email address belongs to you by opening this link within one hour. If you are not signed in, PaperSign asks you to sign in first:\n${url}\n\nIf you did not create a PaperSign account, ignore this email. The address then stays unverified.\n\nPaperSign`,
        {
          heading: "Verify your email address",
          preview:
            "Confirm your email address to use PaperSign. This link expires in one hour.",
          action: { label: "Verify email address", url },
        },
      );
    },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    additionalFields: {
      mfaVerified: {
        type: "boolean",
        required: true,
        defaultValue: false,
        input: false,
      },
      mfaMethod: { type: "string", required: false, input: false },
    },
  },
  databaseHooks: {
    session: {
      create: {
        before: async (session, ctx) => {
          const path = ctx?.path ?? "";
          const mfaVerified = verifiedFactorPaths.has(path);
          return {
            data: {
              ...session,
              mfaVerified,
              mfaMethod: mfaVerified ? factorMethod(path) : null,
            },
          };
        },
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      // Before Better Auth looks the address up: its answer must stay the same
      // for a new and for a known address.
      if (
        ["/sign-up/email", "/update-user"].includes(ctx.path) &&
        ctx.body?.name !== undefined
      ) {
        const name = personName.safeParse(ctx.body.name);
        if (!name.success)
          throw new APIError("BAD_REQUEST", {
            message:
              "Enter a name of up to 100 characters, without a web address or email address.",
          });
        return { context: { body: { ...ctx.body, name: name.data } } };
      }
      if (
        ["/request-password-reset", "/send-verification-email"].includes(
          ctx.path,
        ) &&
        !mailConfigured()
      )
        throw new APIError("SERVICE_UNAVAILABLE", {
          message:
            "Email delivery is not configured. Contact the administrator.",
        });
      // Only an authenticator code can remember a browser. Recovery codes are
      // for emergencies and must not leave a lasting shortcut behind.
      if (
        ctx.path.startsWith("/two-factor/") &&
        ctx.path !== "/two-factor/verify-totp" &&
        ctx.body?.trustDevice
      )
        throw new APIError("BAD_REQUEST", {
          message: "Only an authenticator code can remember this browser.",
        });
      // Better Auth still finds a session that has ended.
      const currentSession = async () => {
        const found = await ctx.context.internalAdapter.findSession(
          (await ctx.getSignedCookie(
            ctx.context.authCookies.sessionToken.name,
            ctx.context.secret,
          )) || "",
        );
        return found && found.session.expiresAt > new Date() ? found : null;
      };
      if (verifiedFactorPaths.has(ctx.path) && ctx.request) {
        const active = await currentSession();
        if (active && !active.user.twoFactorEnabled)
          enrollments.add(ctx.request);
        else if (active) {
          const { token } = active.session;
          const taken = await takeSessionCode(token, active.user.id);
          if (typeof taken === "string")
            throw new APIError("TOO_MANY_REQUESTS", {
              message:
                taken === "account waits"
                  ? `Too many wrong codes. Wait ${CODE_LOCK_MINUTES} minutes and try again.`
                  : "Too many wrong codes. Sign in again.",
            });
          sessionCodes.set(ctx.request, { token, ...taken });
        }
      }
      if (sensitiveFactorPaths.has(ctx.path)) {
        const active = await currentSession();
        if (
          active?.user.twoFactorEnabled &&
          !(active.session as { mfaVerified?: boolean }).mfaVerified
        )
          throw new APIError("FORBIDDEN", {
            message:
              "Confirm your authenticator code in Account security first.",
          });
        if (
          ctx.path === "/two-factor/disable" &&
          (active?.user as { role?: string } | undefined)?.role === "admin"
        )
          throw new APIError("FORBIDDEN", {
            message: "Administrators must keep two-step verification enabled.",
          });
      }
      // Last, so that a request refused above does not count as an attempt.
      const passwordField = passwordFields.get(ctx.path);
      if (passwordField && typeof ctx.body?.[passwordField] === "string") {
        const email =
          ctx.path === "/sign-in/email"
            ? ctx.body.email
            : (await currentSession())?.user.email;
        if (typeof email === "string") {
          const remembered = ctx.context.createAuthCookie("trust_device");
          const check = {
            email,
            browser: await rememberedBrowser(
              email,
              await ctx.getSignedCookie(remembered.name, ctx.context.secret),
            ),
          };
          if (!(await takePasswordAttempt(check)))
            throw new APIError("TOO_MANY_REQUESTS", {
              message: `Too many attempts. Wait ${PASSWORD_WAIT_MINUTES} minutes, or reset your password.`,
            });
          if (ctx.request) passwordChecks.set(ctx.request, check);
        }
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      // Also for a request that was refused before the password was checked.
      const failed = isAPIError(ctx.context.returned);
      const checked = ctx.request && passwordChecks.get(ctx.request);
      if (checked && !failed) await clearPasswordAttempts(checked);
      const code = ctx.request && sessionCodes.get(ctx.request);
      // Somebody who holds the session but not the authenticator does not get to
      // keep guessing in it.
      if (code?.last && failed)
        await db
          .delete(schema.session)
          .where(eq(schema.session.token, code.token));
      // Turning off the authenticator or changing the password forgets every
      // remembered browser, not only this one.
      if (
        ["/two-factor/disable", "/change-password"].includes(ctx.path) &&
        !failed
      ) {
        const userId =
          ctx.context.session?.user.id ?? ctx.context.newSession?.user.id;
        if (userId) await forgetRememberedBrowsers(userId);
        return;
      }
      if (!verifiedFactorPaths.has(ctx.path) || failed) return;
      const result = ctx.context.returned as { token?: string } | undefined;
      const token = ctx.context.newSession?.session.token ?? result?.token;
      if (!token) return;
      const [active] = await db
        .update(schema.session)
        .set({
          mfaVerified: true,
          codeAttempts: 0,
          // A recovery code used later does not undo the authenticator.
          mfaMethod:
            ctx.path === AUTHENTICATOR_PATH
              ? factorMethod(ctx.path)
              : sql`coalesce(${schema.session.mfaMethod}, ${factorMethod(ctx.path)})`,
        })
        .where(eq(schema.session.token, token))
        .returning();
      if (!active) return;
      if (code)
        await db
          .update(twoFactor)
          .set({ failedVerificationCount: 0, lockedUntil: null })
          .where(eq(twoFactor.userId, active.userId));
      // Enrollment also invalidates sessions established before the second
      // factor existed. A stolen older cookie must never gain Admin access.
      // Later codes leave remembered-browser sessions alone. Without the
      // request to tell, behave as enrollment.
      if (ctx.request && !enrollments.has(ctx.request)) return;
      await db
        .delete(schema.session)
        .where(
          and(
            eq(schema.session.userId, active.userId),
            ne(schema.session.id, active.id),
            eq(schema.session.mfaVerified, false),
          ),
        );
    }),
  },
  advanced: { ipAddress: { ipAddressHeaders: ["x-papersign-client-ip"] } },
  rateLimit: {
    enabled: true,
    window: 60,
    max: 30,
    storage: "memory",
    customRules: {
      "/request-password-reset": { window: 600, max: 5 },
      "/send-verification-email": { window: 600, max: 5 },
      "/two-factor/*": { window: 60, max: 10 },
    },
  },
});
