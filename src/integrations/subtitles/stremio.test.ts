import { describe, it, expect } from "vitest";
import { findImdbId, isStremioDownloadUrl, searchStremio } from "./stremio";
import type { FetchImpl } from "../../util/net";

/** Answers by URL substring; records every URL asked. */
function router(routes: Record<string, { status?: number; body: unknown }>): { impl: FetchImpl; urls: string[] } {
  const urls: string[] = [];
  const impl = (async (url: string) => {
    urls.push(String(url));
    const key = Object.keys(routes).find((k) => String(url).includes(k));
    const r = key ? routes[key]! : { status: 404, body: {} };
    const status = r.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => r.body } as unknown as Response;
  }) as unknown as FetchImpl;
  return { impl, urls };
}

const META = (name: string, id: string, year: string) => ({ id, imdb_id: id, name, releaseInfo: year });

describe("isStremioDownloadUrl", () => {
  it("accepts https on a strem.io host only", () => {
    expect(isStremioDownloadUrl("https://subs5.strem.io/en/download/x/file/1")).toBe(true);
    expect(isStremioDownloadUrl("http://subs5.strem.io/x")).toBe(false);
    expect(isStremioDownloadUrl("https://evil.example/subs.strem.io")).toBe(false);
    expect(isStremioDownloadUrl("https://strem.io.evil.example/x")).toBe(false);
    expect(isStremioDownloadUrl("https://localhost/x")).toBe(false);
    expect(isStremioDownloadUrl("not a url")).toBe(false);
  });
});

describe("findImdbId", () => {
  it("prefers an exact name + year match over the first result", async () => {
    const { impl, urls } = router({
      "catalog/movie": {
        body: { metas: [META("Kestrel Rising", "tt1", "2010"), META("Kestrel", "tt2", "1990"), META("Kestrel", "tt3", "2010")] },
      },
    });
    expect(await findImdbId({ title: "Kestrel", year: 2010 }, { fetchImpl: impl })).toBe("tt3");
    expect(urls[0]).toContain("/catalog/movie/top/search=Kestrel.json");
  });

  it("searches series when a season is given", async () => {
    const { impl, urls } = router({ "catalog/series": { body: { metas: [META("Kepler", "tt9", "2020-")] } } });
    expect(await findImdbId({ title: "Kepler", season: 2, episode: 4 }, { fetchImpl: impl })).toBe("tt9");
    expect(urls[0]).toContain("/catalog/series/");
  });

  it("does NOT fall back to a different title when there is no exact match", async () => {
    const { impl } = router({ "catalog/movie": { body: { metas: [META("Kestrel Massacre", "tt1", "2026")] } } });
    expect(await findImdbId({ title: "Kestrel" }, { fetchImpl: impl })).toBeNull();
  });

  it("returns null on no results, a failure, or a thrown error", async () => {
    expect(await findImdbId({ title: "Nope" }, { fetchImpl: router({ "catalog/": { body: { metas: [] } } }).impl })).toBeNull();
    expect(await findImdbId({ title: "Nope" }, { fetchImpl: router({ "catalog/": { status: 500, body: {} } }).impl })).toBeNull();
    const boom = (async () => {
      throw new Error("x");
    }) as unknown as FetchImpl;
    expect(await findImdbId({ title: "Nope" }, { fetchImpl: boom })).toBeNull();
  });
});

describe("searchStremio", () => {
  const SUBS = {
    subtitles: [
      { id: "1", url: "https://subs5.strem.io/a/file/1", lang: "fre", subtitleFileName: "fr.srt" },
      { id: "2", url: "https://subs5.strem.io/a/file/2", lang: "eng", subtitleFileName: "en.srt" },
      { id: "3", url: "https://evil.example/file/3", lang: "eng", subtitleFileName: "bad.srt" },
    ],
  };

  it("looks up a film by IMDb id, floats English first and drops off-host urls", async () => {
    const { impl, urls } = router({
      "catalog/movie": { body: { metas: [META("Kestrel", "tt2", "2010")] } },
      "subtitles/movie/tt2.json": { body: SUBS },
    });
    const res = await searchStremio({ title: "Kestrel", year: 2010 }, { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(urls.some((u) => u.endsWith("/subtitles/movie/tt2.json"))).toBe(true);
    expect(res.hits.map((h) => [h.id, h.language, h.label])).toEqual([
      ["https://subs5.strem.io/a/file/2", "en", "English"],
      ["https://subs5.strem.io/a/file/1", "fr", "French"],
    ]);
    expect(res.hits[0]!.imdbId).toBe("tt2");
  });

  it("looks up an episode as imdbId:season:episode", async () => {
    const { impl, urls } = router({
      "catalog/series": { body: { metas: [META("Kepler", "tt9", "2020")] } },
      "subtitles/series/": { body: SUBS },
    });
    await searchStremio({ title: "Kepler", season: 2, episode: 4 }, { fetchImpl: impl });
    expect(urls.some((u) => u.endsWith("/subtitles/series/tt9:2:4.json"))).toBe(true);
  });

  it("returns no hits, without a request, for a season pack", async () => {
    const { impl, urls } = router({});
    expect(await searchStremio({ title: "Harrowgate", season: 3 }, { fetchImpl: impl })).toEqual({ ok: true, hits: [] });
    expect(urls).toHaveLength(0);
  });

  it("returns no hits when the title is not found", async () => {
    const { impl } = router({ "catalog/": { body: { metas: [] } } });
    expect(await searchStremio({ title: "Nope" }, { fetchImpl: impl })).toEqual({ ok: true, hits: [] });
  });

  it("reports a service failure as an error", async () => {
    const { impl } = router({
      "catalog/": { body: { metas: [META("Kestrel", "tt2", "2010")] } },
      "subtitles/": { status: 503, body: {} },
    });
    const res = await searchStremio({ title: "Kestrel" }, { fetchImpl: impl });
    expect(res.ok).toBe(false);
  });
});

describe("language labels", () => {
  it("names codes outside the built-in table instead of showing the raw code", async () => {
    const { languageLabel } = await import("./opensubtitles");
    expect(languageLabel("el")).toBe("Greek");
    expect(languageLabel("hr")).toBe("Croatian");
    expect(languageLabel("not a code")).toBe("not a code");
  });
});
