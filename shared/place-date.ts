// Suggested text for recipient fields that ask for a place and a date.
// PaperSign recognises those fields by their label, so senders, the API and
// existing invitations need no change. An unknown label gets no suggestion.

export const DATE_STYLES = ["dots", "long", "iso"] as const;
export type DateStyle = (typeof DATE_STYLES)[number];
export const MAX_PLACE_LENGTH = 80;

export interface PlaceDateSettings {
  place: string | null;
  dateStyle: DateStyle | null;
}

export type SuggestionKind = "place-date" | "place" | "date";

const PLACE = "(?:place|location|sted|ort)";
const DATE = "(?:date|dato|datum)";
const JOIN = "(?:/|&|,|-|and|og|och|und)?";
const PATTERNS: Array<[SuggestionKind, RegExp]> = [
  ["place-date", new RegExp(`^${PLACE}${JOIN}${DATE}$`)],
  ["place", new RegExp(`^${PLACE}$`)],
  ["date", new RegExp(`^${DATE}$`)],
];

/** What a field label asks for: "Place / date", "Sted og dato", "Date" and so on. */
export function suggestionKind(label: string): SuggestionKind | undefined {
  const key = label
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s.:*]+/g, "");
  return PATTERNS.find(([, pattern]) => pattern.test(key))?.[0];
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const pad = (value: number) => String(value).padStart(2, "0");

/** The date in the signer's own time zone, in the chosen style. */
export function formatSuggestedDate(date: Date, style: DateStyle): string {
  const day = date.getDate(),
    month = date.getMonth() + 1,
    year = date.getFullYear();
  if (style === "dots") return `${pad(day)}.${pad(month)}.${year}`;
  if (style === "iso") return `${year}-${pad(month)}-${pad(day)}`;
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

// Languages that write a date as 11.12.2026, and those that use 2026-12-11.
// Every other language gets the unambiguous "11 December 2026".
const DOTS = new Set([
  "nb",
  "nn",
  "no",
  "da",
  "de",
  "fi",
  "is",
  "et",
  "pl",
  "cs",
  "sk",
  "ro",
  "ru",
  "uk",
  "tr",
]);
const ISO = new Set(["sv", "lt"]);

/** A date style for someone who has not chosen one, from the browser's languages. */
export function defaultDateStyle(languages: readonly string[]): DateStyle {
  const primary = (languages[0] ?? "").toLowerCase().split("-")[0];
  if (DOTS.has(primary)) return "dots";
  if (ISO.has(primary)) return "iso";
  return "long";
}

/**
 * The text to suggest for a field, or undefined when PaperSign should leave
 * it empty. A place is suggested only when the signer has saved one.
 */
export function suggestFieldText(
  label: string,
  settings: PlaceDateSettings | null | undefined,
  today: Date,
  fallbackStyle: DateStyle,
): string | undefined {
  const kind = suggestionKind(label);
  if (!kind) return undefined;
  const date = formatSuggestedDate(today, settings?.dateStyle ?? fallbackStyle);
  const place = settings?.place;
  if (kind === "date") return date;
  if (!place) return undefined;
  return kind === "place" ? place : `${place}, ${date}`;
}
