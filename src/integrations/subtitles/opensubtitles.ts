// Subtitle search against the OpenSubtitles REST API (api.opensubtitles.com/api/v1).
//
// A third-party service, like OMDb: the user supplies their own free API key
// (from opensubtitles.org), and without one the feature is simply absent rather
// than broken — the same graceful-degradation contract as `omdb.ts`, which this
// module deliberately mirrors in shape so every caller handles one result union.
//
// WHY OPENSUBTITLES. It is the de facto standard subtitle index, it covers the
// same releases torlink searches (scene naming and all), and its REST API is the
// only widely-used subtitle API that is both reliable and returns direct
// download links. The cost is the key: it is free but required, so the key is
// optional in config and the whole feature hides when it is absent.
//
// DEPENDENCY-FREE in the way that matters here: it imports only `src/util/net`
// (for the FetchImpl type) and `src/util/logger`. No
// `node:*` beyond what those already pull, so it runs in the daemon and could be
// reached from the web layer without a build break.
import type { FetchImpl } from "../../util/net";
import { log } from "../../util/logger";

const BASE = "https://api.opensubtitles.com/api/v1";
// OpenSubtitles requires an identifying "AppName vX" User-Agent and blocks
// generic ones, so this does not reuse the shared USER_AGENT.
const OS_USER_AGENT = "torlink v1";

/** One downloadable subtitle the search returned. */
export interface SubtitleHit {
  /** The file id (`files[0].file_id`) as a string — the download route keys on it. */
  id: string;
  /** The release the subtitle was made for ("Kepler.S02E04.1080p.WEB-DL"). */
  filename: string;
  /** Two-letter language code ("en"), or "" when the index gave none. */
  language: string;
  /** Human label for a track menu: "English", "English (SDH)". */
  label: string;
  /** The release's year, when the index reported one. */
  year?: number;
  /** The IMDb id, when the index reported one — useful for a tighter re-search. */
  imdbId?: string;
}

export type SubtitleSearchResult =
  | { ok: true; hits: SubtitleHit[] }
  | { ok: false; error: string };

/**
 * What to search for. A film sends `title` (+ optional `year`); an episode
 * sends `title` + `season` + `episode` (+ optional `year`).
 */
export interface SubtitleQuery {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
}

/** OpenSubtitles account credentials, needed only to download. */
export interface SubtitleLogin {
  username: string;
  password: string;
}

interface OsFile {
  file_id?: number | null;
  file_name?: string | null;
}

interface OsAttributes {
  language?: string | null;
  release?: string | null;
  hearing_impaired?: boolean | null;
  foreign_parts_only?: boolean | null;
  feature_details?: { year?: number | null; imdb_id?: number | null } | null;
  files?: OsFile[] | null;
}

interface OsResponse {
  data?: { attributes?: OsAttributes | null }[] | null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** Display names for the language codes the API returns (ISO 639-1). */
const LANG_LABEL: Record<string, string> = {
  en: "English", es: "Spanish", pt: "Portuguese", fr: "French", de: "German",
  it: "Italian", nl: "Dutch", pl: "Polish", ru: "Russian", ja: "Japanese",
  ko: "Korean", zh: "Chinese", ar: "Arabic", sv: "Swedish", da: "Danish",
  no: "Norwegian", fi: "Finnish", tr: "Turkish",
};

/** The display name for a two-letter language code, or the code itself. */
export function languageLabel(code: string): string {
  const known = LANG_LABEL[code];
  if (known) return known;
  // Anything else ("hrv", "ron", "el"): let the runtime name it, and fall back
  // to the raw code if it can't. Never throws on a malformed code.
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

function labelFor(attrs: OsAttributes, code: string): string {
  const name = languageLabel(code);
  const suffix = attrs.foreign_parts_only ? " (forced)" : attrs.hearing_impaired ? " (SDH)" : "";
  return name ? `${name}${suffix}` : suffix.trim() || "Subtitle";
}

/**
 * Search OpenSubtitles for subtitles matching a title (and, for an episode, a
 * season/episode).
 *
 * Returns `{ ok: false }` rather than throwing on every failure mode — no key,
 * network down, an unexpected shape — mirroring `fetchTitleMetaByName`. The
 * error strings are written to be read by a person on the player page.
 */
export async function searchSubtitles(
  query: SubtitleQuery,
  apiKey: string,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<SubtitleSearchResult> {
  if (!apiKey) return { ok: false, error: "No subtitle key configured" };
  const title = query.title.trim();
  if (!title) return { ok: false, error: "No title to search for" };

  const fetchImpl = opts.fetchImpl ?? (fetch as FetchImpl);
  // The API 301-redirects any query string whose parameters are not lowercase
  // and in alphabetical order, so build it in that order.
  const params = new URLSearchParams();
  if (query.season !== undefined && query.episode !== undefined) {
    params.set("episode_number", String(query.episode));
  }
  params.set("query", title);
  if (query.season !== undefined && query.episode !== undefined) {
    params.set("season_number", String(query.season));
  }
  if (query.year !== undefined) params.set("year", String(query.year));

  try {
    const res = await fetchImpl(`${BASE}/subtitles?${params.toString()}`, {
      method: "GET",
      headers: { Accept: "application/json", "Api-Key": apiKey, "User-Agent": OS_USER_AGENT },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (res.status === 401 || res.status === 403) return { ok: false, error: "OpenSubtitles rejected the key" };
    if (res.status === 429) return { ok: false, error: "OpenSubtitles is rate-limiting — try again shortly" };
    if (!res.ok) return { ok: false, error: `OpenSubtitles unavailable (HTTP ${res.status})` };
    const parsed: unknown = await res.json();
    if (!isObject(parsed)) return { ok: false, error: "Unexpected response from OpenSubtitles" };
    const rows = (parsed as OsResponse).data ?? [];
    const hits: SubtitleHit[] = [];
    for (const row of rows) {
      const attrs = row.attributes;
      const file = attrs?.files?.[0];
      if (!attrs || file?.file_id == null) continue;
      const code = (attrs.language ?? "").trim().toLowerCase();
      const year = attrs.feature_details?.year;
      const imdb = attrs.feature_details?.imdb_id;
      hits.push({
        id: String(file.file_id),
        filename: attrs.release || file.file_name || "",
        language: code,
        label: labelFor(attrs, code),
        year: typeof year === "number" ? year : undefined,
        imdbId: imdb ? `tt${String(imdb).padStart(7, "0")}` : undefined,
      });
    }
    // English first, otherwise the API's own relevance order. Array#sort is
    // stable, so ties keep that order.
    hits.sort((a, b) => Number(b.language === "en") - Number(a.language === "en"));
    return { ok: true, hits };
  } catch (err) {
    log.debug(`subtitles: failed to reach OpenSubtitles: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, error: "Couldn't reach OpenSubtitles" };
  }
}

/**
 * The download link for one hit (`id` is the file id from `searchSubtitles`).
 *
 * `POST /download` returns a short-lived link. OpenSubtitles only issues one to
 * a logged-in account, so a `login` is required; without it this returns null.
 * The caller fetches the link server-side, so the browser never sees it.
 */
export async function subtitleDownloadUrl(
  id: string,
  apiKey: string,
  login: SubtitleLogin | null,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<string | null> {
  const fileId = Number(id);
  if (!apiKey || !login || !Number.isInteger(fileId) || fileId <= 0) return null;
  const fetchImpl = opts.fetchImpl ?? (fetch as FetchImpl);
  const base = { "Content-Type": "application/json", Accept: "application/json", "Api-Key": apiKey, "User-Agent": OS_USER_AGENT };
  try {
    const loginRes = await fetchImpl(`${BASE}/login`, {
      method: "POST",
      headers: base,
      body: JSON.stringify({ username: login.username, password: login.password }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!loginRes.ok) return null;
    const loginBody: unknown = await loginRes.json();
    const token = isObject(loginBody) && typeof loginBody.token === "string" ? loginBody.token : "";
    if (!token) return null;
    const res = await fetchImpl(`${BASE}/download`, {
      method: "POST",
      headers: { ...base, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ file_id: fileId, sub_format: "srt" }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const link = isObject(body) && typeof body.link === "string" ? body.link : "";
    return link || null;
  } catch {
    return null;
  }
}
