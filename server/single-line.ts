import { z } from "zod";

/**
 * Characters that start a new line or change how one reads: controls, line and
 * paragraph separators, and the marks that reverse the text around them.
 */
export const LINE_CONTROLS = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu;

const lineBreak = new RegExp(`${LINE_CONTROLS.source}+`, "gu");
/** Joins text that was typed or pasted over several lines into one line. */
export const singleLine = (value: string) =>
  value.replace(lineBreak, " ").trim();

/**
 * Names and reasons end up on a line of their own in emails and in the signing
 * report. Every field for one uses this rule, so that no value can add a line.
 */
export const singleLineText = (max: number) =>
  z.string().transform(singleLine).pipe(z.string().max(max));
/** What a document is called when its file has no usable name. */
export const UNNAMED_DOCUMENT = "Document.pdf";
// A name goes into emails to people the sender chooses, so it carries no link or
// address. A company name such as Example.no is fine.
const address =
  /:\/\/|(?<![\p{L}\p{N}])www\.|[\p{L}\p{N}]\p{M}*\.(?:\p{L}\p{M}*){2,}(?:[/?#]|:\d)|@[\p{L}\p{N}][\p{L}\p{M}\p{N}.-]*\.\p{L}/iu;
/** Looks past invisible characters, and letters that are written in two parts. */
const holdsAddress = (text: string) =>
  address.test(
    text
      .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
      .normalize("NFC"),
  );
/** The name of a person: an account, a signer or someone invited. */
export const personName = singleLineText(100).pipe(
  z
    .string()
    .min(1)
    .refine((name) => !holdsAddress(name), {
      message: "Enter a name without a web address or email address.",
    }),
);
/**
 * The name of an account or a signer in an email. One from before the rule above
 * can have a link in it.
 */
export const nameInMail = (name: string | undefined, otherwise: string) =>
  personName.safeParse(name).data ?? otherwise;
/**
 * The name of a document in an email to somebody else. The sender chooses it with
 * the file, so a name with a web address or an email address stays out.
 */
export const documentNameInMail = (name: string) => {
  const line = singleLine(name);
  return !line || holdsAddress(line) ? UNNAMED_DOCUMENT : line;
};
