import { describe, it, expect } from "vitest";
import { searchSubtitles, subtitleDownloadUrl } from "./opensubtitles";
import type { FetchImpl } from "../../util/net";

interface Call {
  url: string;
  init?: RequestInit;
}

/** A fetch that answers each call from `replies` in order (the last one repeats). */
function replyImpl(...replies: { status: number; body: unknown }[]): { impl: FetchImpl; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body } as unknown as Response;
  }) as unknown as FetchImpl;
  return { impl, calls };
}

const json = (status: number, body: unknown) => replyImpl({ status, body });

function row(fileId: number | null, attrs: Record<string, unknown> = {}) {
  return {
    id: String(fileId),
    attributes: {
      language: "en",
      release: "Kepler.S02E04.1080p.WEB-DL",
      feature_details: { year: 2024, imdb_id: 1234567 },
      files: fileId === null ? [] : [{ file_id: fileId, file_name: "k.srt" }],
      ...attrs,
    },
  };
}

const SAMPLE = { data: [row(111), row(222, { language: "es", release: "Kepler.S02E04.Spanish" })] };

describe("searchSubtitles", () => {
  it("returns hits keyed by file id, with language, label, year and imdb id", async () => {
    const { impl } = json(200, SAMPLE);
    const res = await searchSubtitles({ title: "Kepler", season: 2, episode: 4 }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits).toHaveLength(2);
    expect(res.hits[0]).toMatchObject({
      id: "111",
      filename: "Kepler.S02E04.1080p.WEB-DL",
      language: "en",
      label: "English",
      year: 2024,
      imdbId: "tt1234567",
    });
    expect(res.hits[1]).toMatchObject({ id: "222", language: "es", label: "Spanish" });
  });

  it("GETs the REST API with the key and a torlink User-Agent", async () => {
    const { impl, calls } = json(200, SAMPLE);
    await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    expect(calls[0]!.url.startsWith("https://api.opensubtitles.com/api/v1/subtitles?")).toBe(true);
    expect(calls[0]!.init?.method).toBe("GET");
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers["Api-Key"]).toBe("KEY");
    expect(headers["User-Agent"]).toMatch(/^torlink v/);
  });

  it("sends episode searches with lowercase, alphabetically ordered parameters", async () => {
    // The API 301-redirects any other ordering.
    const { impl, calls } = json(200, SAMPLE);
    await searchSubtitles({ title: "Kepler", year: 2024, season: 2, episode: 4 }, "KEY", { fetchImpl: impl });
    expect(calls[0]!.url.split("?")[1]).toBe("episode_number=4&query=Kepler&season_number=2&year=2024");
  });

  it("sends no season or episode for a film", async () => {
    const { impl, calls } = json(200, SAMPLE);
    await searchSubtitles({ title: "Ashfall", year: 1999 }, "KEY", { fetchImpl: impl });
    expect(calls[0]!.url.split("?")[1]).toBe("query=Ashfall&year=1999");
  });

  it("skips the request entirely when no key is configured", async () => {
    const { impl, calls } = json(200, SAMPLE);
    const res = await searchSubtitles({ title: "Kepler" }, "", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "No subtitle key configured" });
    expect(calls).toHaveLength(0);
  });

  it("rejects an empty title", async () => {
    const { impl, calls } = json(200, SAMPLE);
    const res = await searchSubtitles({ title: "   " }, "KEY", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "No title to search for" });
    expect(calls).toHaveLength(0);
  });

  it.each([401, 403])("surfaces a bad-key rejection (HTTP %i)", async (status) => {
    const { impl } = json(status, {});
    const res = await searchSubtitles({ title: "Kepler" }, "BAD", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "OpenSubtitles rejected the key" });
  });

  it("surfaces a rate limit", async () => {
    const { impl } = json(429, {});
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    expect(res).toEqual({ ok: false, error: "OpenSubtitles is rate-limiting — try again shortly" });
  });

  it("treats an unexpected shape as an error", async () => {
    const { impl } = json(200, "not an object");
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    expect(res.ok).toBe(false);
  });

  it("returns an empty hit list when the API has no results", async () => {
    const { impl } = json(200, { data: [] });
    expect(await searchSubtitles({ title: "Kestrel" }, "KEY", { fetchImpl: impl })).toEqual({ ok: true, hits: [] });
  });

  it("skips entries with no downloadable file", async () => {
    const { impl } = json(200, { data: [row(null)] });
    expect(await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl })).toEqual({ ok: true, hits: [] });
  });

  it("marks forced and SDH subtitles in the label", async () => {
    const { impl } = json(200, {
      data: [row(1, { foreign_parts_only: true }), row(2, { hearing_impaired: true })],
    });
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits.map((h) => h.label)).toEqual(["English (forced)", "English (SDH)"]);
  });

  it("names a language outside the built-in table", async () => {
    const { impl } = json(200, { data: [row(1, { language: "HI" })] });
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits[0]).toMatchObject({ language: "hi", label: "Hindi" });
  });

  it("sorts English first and otherwise keeps the API's order", async () => {
    const { impl } = json(200, {
      data: [row(1, { language: "fr" }), row(2, { language: "es" }), row(3, { language: "en" })],
    });
    const res = await searchSubtitles({ title: "Kepler" }, "KEY", { fetchImpl: impl });
    if (!res.ok) throw new Error("expected ok");
    expect(res.hits.map((h) => h.language)).toEqual(["en", "fr", "es"]);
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
  const LOGIN = { username: "someone", password: "pw" };

  it("logs in, then POSTs the file id with the bearer token and returns the link", async () => {
    const { impl, calls } = replyImpl(
      { status: 200, body: { token: "JWT" } },
      { status: 200, body: { link: "https://dl.example/111.srt" } },
    );
    const url = await subtitleDownloadUrl("111", "KEY", LOGIN, { fetchImpl: impl });
    expect(url).toBe("https://dl.example/111.srt");
    expect(calls[0]!.url).toBe("https://api.opensubtitles.com/api/v1/login");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ username: "someone", password: "pw" });
    expect(calls[1]!.url).toBe("https://api.opensubtitles.com/api/v1/download");
    expect((calls[1]!.init?.headers as Record<string, string>).Authorization).toBe("Bearer JWT");
    expect(JSON.parse(String(calls[1]!.init?.body))).toMatchObject({ file_id: 111 });
  });

  it("returns null without any request when the key, login or id is missing or invalid", async () => {
    const { impl, calls } = json(200, {});
    expect(await subtitleDownloadUrl("", "KEY", LOGIN, { fetchImpl: impl })).toBeNull();
    expect(await subtitleDownloadUrl("abc", "KEY", LOGIN, { fetchImpl: impl })).toBeNull();
    expect(await subtitleDownloadUrl("111", "", LOGIN, { fetchImpl: impl })).toBeNull();
    expect(await subtitleDownloadUrl("111", "KEY", null, { fetchImpl: impl })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("returns null when the login is rejected, without trying to download", async () => {
    const { impl, calls } = json(401, {});
    expect(await subtitleDownloadUrl("111", "KEY", LOGIN, { fetchImpl: impl })).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("returns null when the download is refused or has no link", async () => {
    const refused = replyImpl({ status: 200, body: { token: "JWT" } }, { status: 406, body: {} });
    expect(await subtitleDownloadUrl("111", "KEY", LOGIN, { fetchImpl: refused.impl })).toBeNull();
    const noLink = replyImpl({ status: 200, body: { token: "JWT" } }, { status: 200, body: {} });
    expect(await subtitleDownloadUrl("111", "KEY", LOGIN, { fetchImpl: noLink.impl })).toBeNull();
  });
});
