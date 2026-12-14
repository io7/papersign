import { describe, expect, it } from "vitest";
import { signingSummaries } from "../server/signing-summary.js";

const now = new Date("2026-12-11T12:00:00Z");
const later = new Date("2026-12-18T12:00:00Z");
const earlier = new Date("2026-12-10T12:00:00Z");
const request = (
  documentId: string,
  name: string,
  state: string,
  signingOrder: number,
  expiresAt = later,
) => ({ documentId, name, state, signingOrder, expiresAt });

describe("Signing progress in the document list", () => {
  it("counts active signers and names the first pending one in signing order", () => {
    const summaries = signingSummaries(
      [
        request("a", "Jordan Lee", "pending", 3),
        request("a", "Alex Morgan", "signed", 1),
        request("a", "Sam Rivera", "pending", 2),
      ],
      now,
    );
    expect(summaries.get("a")).toEqual({
      signed: 1,
      total: 3,
      current: { name: "Sam Rivera", expired: false },
    });
  });

  it("leaves revoked requests out and says when the current link has expired", () => {
    const summaries = signingSummaries(
      [
        request("b", "Revoked signer", "revoked", 1),
        request("b", "Avery Lindqvist", "pending", 2, earlier),
        request("b", "Jordan Lee", "pending", 3),
      ],
      now,
    );
    expect(summaries.get("b")).toEqual({
      signed: 0,
      total: 2,
      current: { name: "Avery Lindqvist", expired: true },
    });
  });

  it("says who declined while the document waits, and leaves them out once the owner continues", () => {
    const stopped = signingSummaries(
      [
        request("f", "Alex Morgan", "signed", 1),
        {
          ...request("f", "Jordan Lee", "declined", 2),
          continuedWithoutAt: null,
        },
        request("f", "Sam Rivera", "pending", 3),
      ],
      now,
    );
    expect(stopped.get("f")).toEqual({
      signed: 1,
      total: 3,
      current: { name: "Jordan Lee", expired: false, declined: true },
    });
    const continued = signingSummaries(
      [
        request("g", "Alex Morgan", "signed", 1),
        {
          ...request("g", "Jordan Lee", "declined", 2),
          continuedWithoutAt: earlier,
        },
        request("g", "Sam Rivera", "pending", 3),
      ],
      now,
    );
    expect(continued.get("g")).toEqual({
      signed: 1,
      total: 2,
      current: { name: "Sam Rivera", expired: false },
    });
  });

  it("keeps documents apart and has no current signer when all have signed", () => {
    const summaries = signingSummaries(
      [
        request("c", "Alex Morgan", "signed", 1),
        request("d", "Jordan Lee", "pending", 1),
      ],
      now,
    );
    expect(summaries.get("c")).toEqual({ signed: 1, total: 1 });
    expect(summaries.get("d")?.current?.name).toBe("Jordan Lee");
    expect(summaries.has("e")).toBe(false);
  });
});
