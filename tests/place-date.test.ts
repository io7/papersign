import { describe, expect, it } from "vitest";
import {
  defaultDateStyle,
  formatSuggestedDate,
  suggestFieldText,
  suggestionKind,
} from "../shared/place-date";

const today = new Date(2026, 11, 11, 23, 30);

describe("Place and date suggestions", () => {
  it("recognises place-and-date labels in the languages PaperSign expects", () => {
    for (const label of [
      "Place / date",
      "Place/date",
      "Place and date",
      "place, date",
      "Place & Date:",
      "Location and date",
      "Sted og dato",
      "Sted/dato",
      "Ort och datum",
      "Ort und Datum",
    ])
      expect(suggestionKind(label), label).toBe("place-date");
    for (const label of ["Place", "Sted", "Location"])
      expect(suggestionKind(label), label).toBe("place");
    for (const label of ["Date", "Dato", "Datum:"])
      expect(suggestionKind(label), label).toBe("date");
  });

  it("leaves every other label alone", () => {
    for (const label of [
      "Name",
      "Title",
      "Date of birth",
      "Signing date and place",
      "Update",
      "Placeholder",
      "Date / place",
      "",
    ])
      expect(suggestionKind(label), label).toBeUndefined();
  });

  it("formats the local date in each style", () => {
    expect(formatSuggestedDate(today, "dots")).toBe("11.12.2026");
    expect(formatSuggestedDate(today, "long")).toBe("11 December 2026");
    expect(formatSuggestedDate(today, "iso")).toBe("2026-12-11");
    expect(formatSuggestedDate(new Date(2027, 0, 5), "dots")).toBe(
      "05.01.2027",
    );
    expect(formatSuggestedDate(new Date(2027, 0, 5), "long")).toBe(
      "5 January 2027",
    );
  });

  it("chooses a date style from the browser's first language", () => {
    expect(defaultDateStyle(["nb-NO", "en"])).toBe("dots");
    expect(defaultDateStyle(["de"])).toBe("dots");
    expect(defaultDateStyle(["sv-SE"])).toBe("iso");
    expect(defaultDateStyle(["en-US", "nb"])).toBe("long");
    expect(defaultDateStyle(["en-GB"])).toBe("long");
    expect(defaultDateStyle([])).toBe("long");
  });

  it("suggests the saved place with today's date, and the date alone for everyone", () => {
    const saved = { place: "Tromsø", dateStyle: "dots" as const };
    expect(suggestFieldText("Place / date", saved, today, "long")).toBe(
      "Tromsø, 11.12.2026",
    );
    expect(suggestFieldText("Sted", saved, today, "long")).toBe("Tromsø");
    expect(suggestFieldText("Date", saved, today, "long")).toBe("11.12.2026");
    expect(suggestFieldText("Name", saved, today, "long")).toBeUndefined();
    // No saved place: only a date field gets a suggestion, in the fallback style.
    expect(suggestFieldText("Place / date", null, today, "long")).toBe(
      undefined,
    );
    expect(suggestFieldText("Place", null, today, "long")).toBeUndefined();
    expect(suggestFieldText("Dato", null, today, "dots")).toBe("11.12.2026");
    expect(
      suggestFieldText(
        "Date",
        { place: null, dateStyle: "iso" },
        today,
        "dots",
      ),
    ).toBe("2026-12-11");
  });
});
