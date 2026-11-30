import { describe, expect, it } from "vitest";
import {
  shouldOfferSubtitleSearch,
  subtitleQueryFor,
  subtitleResultRows,
  subtitleSearchNotice,
} from "./subtitleSearchModel";
import type { SubtitleSearchResponse } from "../wire";

describe("subtitleQueryFor", () => {
  it("parses a film to title and year", () => {
    expect(subtitleQueryFor("Ashfall.1999.1080p.BluRay.x264")).toEqual({
      title: "Ashfall",
      year: 1999,
    });
  });

  it("parses an episode to title, season and episode", () => {
    expect(subtitleQueryFor("Kepler.S02E04.1080p.WEB-DL")).toEqual({
      title: "Kepler",
      season: 2,
      episode: 4,
    });
  });

  it("parses a season pack to title and season, no episode", () => {
    expect(subtitleQueryFor("Harrowgate.S03.1080p.WEB-DL")).toEqual({
      title: "Harrowgate",
      season: 3,
    });
  });

  it("returns null for a name with no title", () => {
    // A name that is only quality noise gives nothing to search for.
    expect(subtitleQueryFor("1080p.WEB-DL.x265")).toBeNull();
  });

  it("returns null for an empty name", () => {
    expect(subtitleQueryFor("")).toBeNull();
  });
});

describe("shouldOfferSubtitleSearch", () => {
  const FILM = "Ashfall.1999.1080p.BluRay.x264";

  it("offers when configured, no subs, and a parseable name", () => {
    expect(shouldOfferSubtitleSearch(true, false, FILM)).toBe(true);
  });

  it("does not offer when the server has no key", () => {
    expect(shouldOfferSubtitleSearch(false, false, FILM)).toBe(false);
  });

  it("does not offer when the file already has renderable subs", () => {
    expect(shouldOfferSubtitleSearch(true, true, FILM)).toBe(false);
  });

  it("does not offer when the name does not parse to a title", () => {
    expect(shouldOfferSubtitleSearch(true, false, "1080p.WEB-DL.x265")).toBe(false);
  });
});

describe("subtitleResultRows", () => {
  it("maps hits to rows, marking the English one preferred", () => {
    const res: SubtitleSearchResponse = {
      status: "ok",
      hits: [
        { id: "1", filename: "en.srt", language: "en", label: "English" },
        { id: "2", filename: "es.srt", language: "es", label: "Spanish" },
      ],
    };
    const rows = subtitleResultRows(res);
    expect(rows).toEqual([
      { id: "1", label: "English", filename: "en.srt", preferred: true },
      { id: "2", label: "Spanish", filename: "es.srt", preferred: false },
    ]);
  });

  it("returns null for a no-key response", () => {
    expect(subtitleResultRows({ status: "no-key" })).toBeNull();
  });

  it("returns null for an error response", () => {
    expect(subtitleResultRows({ status: "error", error: "boom" })).toBeNull();
  });

  it("returns null for an empty hit list", () => {
    expect(subtitleResultRows({ status: "ok", hits: [] })).toBeNull();
  });
});

describe("subtitleSearchNotice", () => {
  it("points at the terminal for no-key", () => {
    expect(subtitleSearchNotice({ status: "no-key" })).toContain("Settings in the terminal");
  });

  it("surfaces the error message", () => {
    expect(subtitleSearchNotice({ status: "error", error: "OpenSubtitles rejected the key" })).toBe(
      "OpenSubtitles rejected the key",
    );
  });

  it("says nothing was found for an empty ok", () => {
    expect(subtitleSearchNotice({ status: "ok", hits: [] })).toBe("No subtitles found for this title.");
  });
});
