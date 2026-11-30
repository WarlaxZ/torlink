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

import { fetchSubtitleBytes } from "./index";

/** A fetch answering each call in order; bodies are streamed in the given chunks. */
function sequence(
  ...replies: { status: number; headers?: Record<string, string>; chunks?: Uint8Array[] }[]
): { impl: FetchImpl; urls: string[]; inits: (RequestInit | undefined)[] } {
  const urls: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    urls.push(String(url));
    inits.push(init);
    const r = replies[Math.min(urls.length - 1, replies.length - 1)]!;
    const chunks = [...(r.chunks ?? [])];
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: new Headers(r.headers ?? {}),
      body: {
        getReader: () => ({
          read: async () => (chunks.length ? { done: false, value: chunks.shift()! } : { done: true, value: undefined }),
          cancel: async () => {},
        }),
      },
    } as unknown as Response;
  }) as unknown as FetchImpl;
  return { impl, urls, inits };
}

const bytes = (n: number) => new Uint8Array(n).fill(65);

describe("fetchSubtitleBytes", () => {
  it("returns the body, joined from its chunks", async () => {
    const { impl, inits } = sequence({ status: 200, chunks: [bytes(3), bytes(2)] });
    const res = await fetchSubtitleBytes("https://subs5.strem.io/a/file/1", { fetchImpl: impl });
    expect(res).toEqual({ ok: true, bytes: bytes(5) });
    expect(inits[0]?.redirect).toBe("manual");
  });

  it("stops reading once the body passes the cap, instead of buffering it all", async () => {
    const { impl } = sequence({ status: 200, chunks: [bytes(600), bytes(600), bytes(600)] });
    const res = await fetchSubtitleBytes("https://subs5.strem.io/a/file/1", { fetchImpl: impl, maxBytes: 1000 });
    expect(res).toEqual({ ok: false, error: "subtitle too large" });
  });

  it("rejects an oversized Content-Length without reading the body", async () => {
    const { impl } = sequence({ status: 200, headers: { "content-length": "99999999" }, chunks: [bytes(1)] });
    const res = await fetchSubtitleBytes("https://subs5.strem.io/a/file/1", { fetchImpl: impl, maxBytes: 1000 });
    expect(res).toEqual({ ok: false, error: "subtitle too large" });
  });

  it("follows a redirect to another public https host", async () => {
    const { impl, urls } = sequence(
      { status: 302, headers: { location: "https://cdn.example.com/s.srt" } },
      { status: 200, chunks: [bytes(2)] },
    );
    const res = await fetchSubtitleBytes("https://subs5.strem.io/a/file/1", { fetchImpl: impl });
    expect(res.ok).toBe(true);
    expect(urls).toEqual(["https://subs5.strem.io/a/file/1", "https://cdn.example.com/s.srt"]);
  });

  it.each([
    "http://192.168.1.5/s.srt",
    "https://192.168.1.5/s.srt",
    "https://localhost/s.srt",
    "http://cdn.example.com/s.srt",
    "https://printer.local/s.srt",
  ])("refuses to follow a redirect to %s", async (target) => {
    const { impl, urls } = sequence({ status: 302, headers: { location: target } });
    const res = await fetchSubtitleBytes("https://subs5.strem.io/a/file/1", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "subtitle address not allowed" });
    expect(urls).toHaveLength(1);
  });

  it("refuses a non-https or private starting URL without any request", async () => {
    const { impl, urls } = sequence({ status: 200, chunks: [bytes(1)] });
    expect((await fetchSubtitleBytes("http://subs5.strem.io/x", { fetchImpl: impl })).ok).toBe(false);
    expect((await fetchSubtitleBytes("https://127.0.0.1/x", { fetchImpl: impl })).ok).toBe(false);
    expect(urls).toHaveLength(0);
  });

  it("gives up after too many redirects", async () => {
    const { impl } = sequence({ status: 302, headers: { location: "https://cdn.example.com/loop" } });
    const res = await fetchSubtitleBytes("https://subs5.strem.io/a/file/1", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "too many redirects" });
  });
});
