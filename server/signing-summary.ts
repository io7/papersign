import type { SigningSummary } from "../shared/types.js";

export type SummaryRequest = {
  documentId: string;
  name: string;
  state: string;
  signingOrder: number;
  expiresAt: Date;
  continuedWithoutAt?: Date | null;
};

/** A declined request stops the document until the owner continues without it. */
const blockingDecline = (request: SummaryRequest) =>
  request.state === "declined" && !request.continuedWithoutAt;

/**
 * How far each waiting document has come, for the document list: how many of
 * the active signers have signed, and whose turn it is. Revoked requests and
 * declines the owner continued without are not active. Signing is serial, so
 * the current signer is the first request in signing order that holds the
 * queue: a pending one, or a decline that waits for the owner. When the
 * current link has expired, it holds up everyone after it, which the list says.
 */
export function signingSummaries(
  requests: SummaryRequest[],
  now = new Date(),
): Map<string, SigningSummary> {
  const byDocument = new Map<string, SummaryRequest[]>();
  for (const request of requests) {
    if (request.state === "revoked") continue;
    if (request.state === "declined" && !blockingDecline(request)) continue;
    const list = byDocument.get(request.documentId) ?? [];
    list.push(request);
    byDocument.set(request.documentId, list);
  }
  const summaries = new Map<string, SigningSummary>();
  for (const [documentId, list] of byDocument) {
    const holding = list
      .filter(
        (request) => request.state === "pending" || blockingDecline(request),
      )
      .sort((a, b) => a.signingOrder - b.signingOrder);
    const current = holding[0];
    let summary: SigningSummary["current"];
    if (current && current.state === "declined")
      summary = { name: current.name, expired: false, declined: true };
    else if (current)
      summary = { name: current.name, expired: current.expiresAt <= now };
    summaries.set(documentId, {
      signed: list.filter((request) => request.state === "signed").length,
      total: list.length,
      ...(summary ? { current: summary } : {}),
    });
  }
  return summaries;
}
