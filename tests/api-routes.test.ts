import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
vi.mock("../server/mail.js", () => ({
  mailConfigured: () => true,
  sendSecurityMail: async () => {},
}));
import { buildApp } from "../server/app.js";
import { pool } from "../server/db.js";
import { requireIsolatedDatabase } from "./helpers/in-process.js";

let app: FastifyInstance;
beforeAll(async () => {
  requireIsolatedDatabase();
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await pool.end();
});

let addresses = 0;
/** Sends the same request from one new address; answers the last response. */
async function repeat(
  times: number,
  url: string,
  headers: Record<string, string> = {},
) {
  const remoteAddress = `127.53.0.${++addresses}`;
  let response = await app.inject({ url, headers, remoteAddress });
  for (let count = 1; count < times; count++)
    response = await app.inject({ url, headers, remoteAddress });
  return response;
}

describe("The rules for the API follow the matched route", () => {
  it.each([
    "/api/health",
    "/%61pi/health",
    "/ap%69/health",
    "/api/no-such-route",
    "/%61pi/no-such-route",
  ])("limits %s and keeps it out of caches", async (url) => {
    const allowed = await repeat(180, url);
    expect(allowed.statusCode).toBe(url.endsWith("health") ? 200 : 404);
    expect(allowed.headers["cache-control"]).toBe("private, no-store");
    const limited = await repeat(181, url);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["cache-control"]).toBe("private, no-store");
  });

  it("counts both spellings of a route together", async () => {
    const remoteAddress = `127.53.0.${++addresses}`;
    for (let count = 0; count < 180; count++)
      await app.inject({
        url: count % 2 ? "/api/health" : "/%61pi/health",
        remoteAddress,
      });
    for (const url of ["/api/health", "/%61pi/health"])
      expect((await app.inject({ url, remoteAddress })).statusCode).toBe(429);
  });

  it("keeps the stricter limit of a route for another spelling", async () => {
    const remoteAddress = `127.53.0.${++addresses}`;
    const statuses: number[] = [];
    for (let count = 0; count < 6; count++)
      statuses.push(
        (
          await app.inject({
            method: "POST",
            url: `/%61pi/sign/${"a".repeat(43)}/verification/send`,
            remoteAddress,
          })
        ).statusCode,
      );
    expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
  });

  it("counts requests with a wrong API key", async () => {
    const wrong = () => ({
      Authorization: `Bearer psk_${randomBytes(32).toString("base64url")}`,
    });
    for (const url of ["/api/documents", "/api/no-such-route"]) {
      expect((await repeat(180, url, wrong())).statusCode).toBe(401);
      expect((await repeat(181, url, wrong())).statusCode).toBe(429);
    }
  });

  it("still refuses a change without the browser headers, in any spelling", async () => {
    for (const url of ["/api/signatures", "/%61pi/signatures"])
      expect(
        (await app.inject({ method: "POST", url, payload: {} })).statusCode,
      ).toBe(403);
  });

  it("never limits page files, and does not look up keys for them", async () => {
    const page = await repeat(185, "/documents", {
      Authorization: `Bearer psk_${randomBytes(32).toString("base64url")}`,
    });
    // 404 without a built web client, as in a source checkout.
    expect([200, 404]).toContain(page.statusCode);
    expect(page.headers["cache-control"]).not.toBe("private, no-store");
  });
});
