import { describe, it, expect } from "vitest";
import { findSubtitles, resolveSubtitleDownload } from "./index";
import type { FetchImpl } from "../../util/net";

function router(routes: Record<string, unknown>): { impl: FetchImpl; urls: string[] } {
  const urls: string[] = [];
  const impl = (async (url: string) => {
    urls.push(String(url));
    const key = Object.keys(routes).find((k) => String(url).includes(k));
    const ok = key !== undefined;
    return { ok, status: ok ? 200 : 404, json: async () => (ok ? routes[key!] : {}) } as unknown as Response;
  }) as unknown as FetchImpl;
  return { impl, urls };
}

const CATALOG = { metas: [{ imdb_id: "tt2", name: "Kestrel", releaseInfo: "2010" }] };
const STREM = { subtitles: [{ url: "https://subs5.strem.io/a/file/2", lang: "eng", subtitleFileName: "en.srt" }] };
const OS = { data: [{ attributes: { language: "en", release: "Kestrel", files: [{ file_id: 7 }] } }] };

describe("findSubtitles", () => {
  it("uses the keyless provider and never touches OpenSubtitles when it has hits", async () => {
    const { impl, urls } = router({ "catalog/movie": CATALOG, "subtitles/movie/tt2.json": STREM });
    const res = await findSubtitles({ title: "Kestrel" }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits[0]!.id).toBe("https://subs5.strem.io/a/file/2");
    expect(urls.some((u) => u.includes("api.opensubtitles.com"))).toBe(false);
  });

  it("falls back to OpenSubtitles when the keyless search is empty and a key is set", async () => {
    const { impl } = router({ "catalog/": { metas: [] }, "api.opensubtitles.com/api/v1/subtitles": OS });
    const res = await findSubtitles({ title: "Kestrel" }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits[0]!.id).toBe("7");
  });

  it("is keyless-only with no key: empty means empty, no OpenSubtitles call", async () => {
    const { impl, urls } = router({ "catalog/": { metas: [] } });
    expect(await findSubtitles({ title: "Kestrel" }, "", { fetchImpl: impl })).toEqual({ ok: true, hits: [] });
    expect(urls.some((u) => u.includes("api.opensubtitles.com"))).toBe(false);
  });
});

describe("resolveSubtitleDownload", () => {
  it("passes a strem.io url straight through, with no key or login", async () => {
    expect(await resolveSubtitleDownload("https://subs5.strem.io/a/file/2", "", null)).toEqual({
      ok: true,
      url: "https://subs5.strem.io/a/file/2",
    });
  });

  it("refuses any other url instead of fetching it", async () => {
    const res = await resolveSubtitleDownload("https://evil.example/x", "KEY", { username: "u", password: "p" });
    expect(res).toMatchObject({ ok: false, status: 400 });
    const local = await resolveSubtitleDownload("http://169.254.169.254/latest", "KEY", { username: "u", password: "p" });
    expect(local).toMatchObject({ ok: false, status: 400 });
  });

  it("needs a key, then a login, for an OpenSubtitles file id", async () => {
    expect(await resolveSubtitleDownload("7", "", null)).toMatchObject({ ok: false, status: 400 });
    const res = await resolveSubtitleDownload("7", "KEY", null);
    expect(res).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("subtitleUsername") });
  });
});
