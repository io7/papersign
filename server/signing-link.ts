import { config } from "./config.js";
import { unseal } from "./storage.js";
import type { invitations } from "./schema.js";

/** How long a signing link lasts once the signer's turn has opened. */
export const SIGNING_LINK_MS = 7 * 86400_000;

/** A signer's private link and the closing lines every signing email shares. */
export function signingLinkText(invitation: typeof invitations.$inferSelect) {
  const url = `${config.APP_URL}/sign/${unseal(invitation.sealedToken)}`;
  return {
    url,
    text: `Open your private signing link:\n${url}\n\nThis link expires on ${invitation.expiresAt.toISOString().slice(0, 10)}. You can upload or draw your signature.\n\nPaperSign`,
  };
}
