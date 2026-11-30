import { describe, it, expect } from "vitest";
import { searchSubtitles, subtitleDownloadUrl } from "./opensubtitles";
import type { FetchImpl } from "../../util/net";

function jsonImpl(status: number, body: unknown): { impl: FetchImpl; urls: string[]; bodies: string[] } {
  const urls: string[] = [];
  const bodies: string[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    urls.push(String(url));
    if (init?.body) bodies.push(String(init.body));
    return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
  }) as unknown as FetchImpl;
  return { impl, urls, bodies };
}

const SAMPLE = {
  data: {
    subtitles: [
      {
        attributes: { id: 111, fileName: "Kepler.S02E04.1080p.English.srt", languages: "eng", movieYear: 2024, imdbID: "tt1" },
        files: [{ url: "https://cdn/111.srt" }],
      },
      {
        attributes: { id: 222, fileName: "Kepler.S02E04.1080p.Spanish.srt", languages: "spa", movieYear: 2024 },
        files: [{ url: "https://cdn/222.srt" }],
      },
    ],
  },
};

describe("searchSubtitles", () => {
  it("returns hits with id, filename, language and label", async () => {
    const { impl } = jsonImpl(200, SAMPLE);
    const res = await searchSubtitles({ title: "Kepler", season: 2, episode: 4 }, "KEY", { fetchImpl: impl });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.hits).toHaveLength(2);
    expect(res.hits[0]).toMatchObject({ id: "111", filename: "Kepler.S02E04.1080p.English.srt", language: "en", label: "English", year: 2024, imdbId: "tt1" });
    expect(res.hits[1]).toMatchObject({ id: "222", language: "es", label: "Spanish" });
  });

  it("sends the title, year, season and episode in the body", async () => {
    const { impl, bodies } = jsonImpl(200, SAMPLE);
    await searchSubtitles({ title: "Kepler", year: 2024, season: 2, episode: 4 }, "KEY", { fetchImpl: impl });
    const sent = JSON.parse(bodies[0]!) as Record<string, unknown>;
    expect(sent.query).toBe("Kepler");
    expect(sent.movieYear).toBe(2024);
    expect(sent.season).toBe(2);
    expect(sent.episode).toBe(4);
  });

  it("sends no season or episode for a film", async () => {
    const { impl, bodies } = jsonImpl(200, SAMPLE);
    await searchSubtitles({ title: "Ashfall", year: 1999 }, "KEY", { fetchImpl: impl });
    const sent = JSON.parse(bodies[0]!) as Record<string, unknown>;
    expect(sent.query).toBe("Ashfall");
    expect(sent.movieYear).toBe(1999);
    expect(sent.season).toBeUndefined();
    expect(sent.episode).toBeUndefined();
  });

  it("skips the request entirely when no key is configured", async () => {
    const { impl, urls } = jsonImpl(200, SAMPLE);
    const res = await searchSubtitles({ title: "Kepler" }, "", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "No subtitle key configured" });
    expect(urls).toHaveLength(0);
  });

  it("rejects an empty title", async () => {
    const { impl, urls } = jsonImpl(200, SAMPLE);
    const res = await searchSubtitles({ title: "   " }, "KEY", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "No title to search for" });
    expect(urls).toHaveLength(0);
  });

  it("surfaces a bad-key rejection", async () => {
    const { impl } = jsonImpl(401, {});
    const res = await searchSubtitles({ title: "Kepler" }, "BAD", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "OpenSubtitles rejected the key" });
  });

  it("surfaces a rate limit", async () => {
    const { impl } = jsonImpl(429, {});
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "OpenSubtitles is rate-limiting — try again shortly" });
  });

  it("treats an unexpected shape as an error", async () => {
    const { impl } = jsonImpl(200, "not an object");
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    expect(res.ok).toBe(false);
  });

  it("returns an empty hit list when the API has no results", async () => {
    const { impl } = jsonImpl(200, { data: { subtitles: [] } });
    const res = await searchSubtitles({ title: "Kestrel" }, "KEY", { fetchImpl: impl });
    expect(res).toEqual({ ok: true, hits: [] });
  });

  it("skips entries with no id", async () => {
    const { impl } = jsonImpl(200, {
      data: { subtitles: [{ attributes: { fileName: "no-id.srt", languages: "eng" }, files: [] }] },
    });
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    expect(res).toEqual({ ok: true, hits: [] });
  });

  it("marks a forced subtitle in the label", async () => {
    const { impl } = jsonImpl(200, {
      data: { subtitles: [{ attributes: { id: 1, fileName: "f.srt", languages: "eng", features: "Forced" }, files: [] }] },
    });
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits[0]!.label).toBe("English (forced)");
  });

  it("maps an unrecognised language code through lowercased", async () => {
    const { impl } = jsonImpl(200, {
      data: { subtitles: [{ attributes: { id: 1, fileName: "x.srt", languages: "HIN" }, files: [] }] },
    });
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits[0]!.language).toBe("hin");
    expect(res.hits[0]!.label).toBe("hin");
  });

  it("sorts English hits first on a relevance tie", async () => {
    // The API order is Spanish first; the stable sort must float English up.
    const { impl } = jsonImpl(200, {
      data: {
        subtitles: [
          { attributes: { id: 1, fileName: "es.srt", languages: "spa" }, files: [] },
          { attributes: { id: 2, fileName: "en.srt", languages: "eng" }, files: [] },
        ],
      },
    });
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits[0]!.language).toBe("en");
    expect(res.hits[1]!.language).toBe("es");
  });

  it("reports a network failure as a friendly error", async () => {
    const impl = (async () => {
      throw new Error("boom");
    }) as unknown as FetchImpl;
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "Couldn't reach OpenSubtitles" });
  });
});

describe("subtitleDownloadUrl", () => {
  it("returns the first file's URL for an id", async () => {
    const { impl, urls } = jsonImpl(200, {
      data: { subtitles: [{ attributes: { id: 111 }, files: [{ url: "https://cdn/111.srt" }] }] },
    });
    const url = await subtitleDownloadUrl("111", "KEY", { fetchImpl: impl });
    expect(url).toBe("https://cdn/111.srt");
    expect(urls[0]).toContain("/111");
  });

  it("returns null for a missing key or id", async () => {
    const { impl, urls } = jsonImpl(200, {});
    expect(await subtitleDownloadUrl("", "KEY", { fetchImpl: impl })).toBeNull();
    expect(await subtitleDownloadUrl("111", "", { fetchImpl: impl })).toBeNull();
    expect(urls).toHaveLength(0);
  });

  it("returns null when the API has no file", async () => {
    const { impl } = jsonImpl(200, { data: { subtitles: [{ attributes: { id: 111 }, files: [] }] } });
    expect(await subtitleDownloadUrl("111", "KEY", { fetchImpl: impl })).toBeNull();
  });

  it("returns null on a non-2xx", async () => {
    const { impl } = jsonImpl(404, {});
    expect(await subtitleDownloadUrl("111", "KEY", { fetchImpl: impl })).toBeNull();
  });
});
