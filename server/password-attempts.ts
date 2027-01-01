import { createHash } from "node:crypto";
import { eq, lt, sql } from "drizzle-orm";
import { db } from "./db.js";
import { passwordAttempts } from "./account-security-schema.js";

/** Passwords that may be tried for one address before it has to wait. */
export const PASSWORD_ATTEMPTS = 10;
export const PASSWORD_WAIT_MINUTES = 15;

/**
 * Whose password is checked. A browser that the account remembers has a count of
 * its own, so that somebody else's wrong passwords do not keep its owner out.
 */
export type PasswordCheck = { email: string; browser?: string };

// The table holds no addresses, and one that has no account is counted the same
// way: the answer must not tell which addresses have one.
const digest = ({ email, browser }: PasswordCheck) =>
  createHash("sha256")
    .update(JSON.stringify([email.trim().toLowerCase(), browser ?? ""]))
    .digest("hex");

/**
 * Counts an attempt before the password is checked, so that parallel requests
 * cannot get more of them. False means wait. The count is stored: it holds for
 * every network address and survives a restart. The last attempt starts the wait
 * anew. The right password or a password reset clears the count.
 */
export async function takePasswordAttempt(check: PasswordCheck) {
  const ends = sql`now() + ${PASSWORD_WAIT_MINUTES} * interval '1 minute'`;
  await db
    .delete(passwordAttempts)
    .where(lt(passwordAttempts.expiresAt, sql`now()`));
  const [row] = await db
    .insert(passwordAttempts)
    .values({ addressHash: digest(check), attempts: 1, expiresAt: ends })
    .onConflictDoUpdate({
      target: passwordAttempts.addressHash,
      set: {
        attempts: sql`case when ${passwordAttempts.expiresAt} <= now() then 1 else ${passwordAttempts.attempts} + 1 end`,
        expiresAt: sql`case when ${passwordAttempts.expiresAt} <= now() or ${passwordAttempts.attempts} + 1 = ${PASSWORD_ATTEMPTS} then ${ends} else ${passwordAttempts.expiresAt} end`,
      },
    })
    .returning({ attempts: passwordAttempts.attempts });
  return row.attempts <= PASSWORD_ATTEMPTS;
}
export async function clearPasswordAttempts(check: PasswordCheck) {
  await db
    .delete(passwordAttempts)
    .where(eq(passwordAttempts.addressHash, digest(check)));
}
