import type { SigningSummary } from "../shared/types.js";

export type SummaryRequest = {
  documentId: string;
  name: string;
  state: string;
  signingOrder: number;
  expiresAt: Date;
};

/**
 * How far each waiting document has come, for the document list: how many of
 * the active (not revoked) signers have signed, and whose turn it is. Signing
 * is serial, so the current signer is the first pending request in signing
 * order. When that request's link has expired, it holds up everyone after it,
 * which the list says.
 */
export function signingSummaries(
  requests: SummaryRequest[],
  now = new Date(),
): Map<string, SigningSummary> {
  const byDocument = new Map<string, SummaryRequest[]>();
  for (const request of requests) {
    if (request.state === "revoked") continue;
    const list = byDocument.get(request.documentId) ?? [];
    list.push(request);
    byDocument.set(request.documentId, list);
  }
  const summaries = new Map<string, SigningSummary>();
  for (const [documentId, list] of byDocument) {
    const pending = list
      .filter((request) => request.state === "pending")
      .sort((a, b) => a.signingOrder - b.signingOrder);
    const current = pending[0];
    summaries.set(documentId, {
      signed: list.filter((request) => request.state === "signed").length,
      total: list.length,
      ...(current
        ? {
            current: {
              name: current.name,
              expired: current.expiresAt <= now,
            },
          }
        : {}),
    });
  }
  return summaries;
}
