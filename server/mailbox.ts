import { sql, type SQLWrapper } from "drizzle-orm";

/**
 * One mailbox, however the address was typed: letter case and a "+tag" do not
 * change where mail arrives. Only for counting; a proof keeps its own address.
 */
export const mailboxOf = (address: SQLWrapper | string) =>
  sql`regexp_replace(lower(${address}), '[+][^@]*@', '@')`;
