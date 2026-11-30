// Subtitle search against the OpenSubtitles v2 API.
//
// A third-party service, like OMDb: the user supplies their own free API key
// (from opensubtitles.org), and without one the feature is simply absent rather
// than broken — the same graceful-degradation contract as `omdb.ts`, which this
// module deliberately mirrors in shape so every caller handles one result union.
//
// WHY OPENSUBTITLES. It is the de facto standard subtitle index, it covers the
// same releases torlink searches (scene naming and all), and its v2 API is the
// only widely-used subtitle API that is both reliable and returns direct
// download URLs. The cost is the key: it is free but required, so the key is
// optional in config and the whole feature hides when it is absent.
//
// DEPENDENCY-FREE in the way that matters here: it imports only `src/util/net`
// (for the FetchImpl type and the shared USER_AGENT) and `src/util/logger`. No
// `node:*` beyond what those already pull, so it runs in the daemon and could be
// reached from the web layer without a build break.
import type { FetchImpl } from "../../util/net";
import { USER_AGENT } from "../../util/net";
import { log } from "../../util/logger";

const ENDPOINT = "https://api.opensubtitles.org/v2/subtitles";

/** One downloadable subtitle the search returned. */
export interface SubtitleHit {
  /** OpenSubtitles' numeric id, as a string — the download route keys on it. */
  id: string;
  /** The file's name as the index lists it ("Kepler.S02E04.1080p.English.srt"). */
  filename: string;
  /** BCP-47-ish language code ("en"), or "" when the index gave none. */
  language: string;
  /** Human label for a track menu: "English", "English (forced)". */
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
 * sends `title` + `season` + `episode` (+ optional `year`). The two shapes are
 * one union because the player page has exactly one of them at a time: it
 * parsed the release name and knows whether it is a film or an episode.
 */
export interface SubtitleQuery {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
}

interface OsSubtitleFile {
  url?: string | null;
  extension?: string | null;
}

interface OsSubtitleAttributes {
  id?: number | string | null;
  fileName?: string | null;
  languages?: string | null;
  movieYear?: number | null;
  imdbID?: string | null;
  features?: string | null;
  hearingImpaired?: number | null;
}

interface OsSubtitle {
  attributes?: OsSubtitleAttributes | null;
  files?: OsSubtitleFile[] | null;
}

interface OsResponse {
  data?: { subtitles?: OsSubtitle[] | null } | null;
  errors?: unknown;
}

function isOsResponse(v: unknown): v is OsResponse {
  return typeof v === "object" && v !== null;
}

/**
 * Map an OpenSubtitles language string to a BCP-47 code and a label.
 *
 * The API returns a comma-separated list of ISO 639-2/T codes ("eng,spa"). We
 * take the FIRST (the primary language) and map it to the two-letter code the
 * rest of this codebase uses (`subtitleFiles.ts` builds `<track srclang>` from
 * the same codes). Unrecognised codes pass through lowercased rather than being
 * dropped — a language we do not name is still a language the user may read.
 */
const OS_LANG_TO_CODE: Record<string, string> = {
  eng: "en", spa: "es", por: "pt", fre: "fr", deu: "de", ita: "it", dut: "nl",
  pol: "pl", rus: "ru", jpn: "ja", kor: "ko", chi: "zh", ara: "ar", swe: "sv",
  dan: "da", nor: "no", fin: "fi", tur: "tr",
};

const OS_LANG_TO_LABEL: Record<string, string> = {
  eng: "English", spa: "Spanish", por: "Portuguese", fre: "French", deu: "German",
  ita: "Italian", dut: "Dutch", pol: "Polish", rus: "Russian", jpn: "Japanese",
  kor: "Korean", chi: "Chinese", ara: "Arabic", swe: "Swedish", dan: "Danish",
  nor: "Norwegian", fin: "Finnish", tur: "Turkish",
};

function parseLanguage(raw: string | null | undefined): { code: string; label: string } {
  const first = (raw ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  if (!first) return { code: "", label: "" };
  const code = OS_LANG_TO_CODE[first] ?? first;
  const label = OS_LANG_TO_LABEL[first] ?? first;
  return { code, label };
}

/**
 * Whether the index marked this subtitle as "forced" or "SDH", so the label can
 * say so — the same distinction `subtitleFiles.ts` makes for sibling files.
 */
function featureSuffix(features: string | null | undefined): string {
  const f = (features ?? "").toLowerCase();
  if (f.includes("forced")) return " (forced)";
  if (f.includes("sdh")) return " (SDH)";
  return "";
}

/**
 * Search OpenSubtitles for subtitles matching a title (and, for an episode, a
 * season/episode).
 *
 * Returns `{ ok: false }` rather than throwing on every failure mode — no key,
 * network down, an unexpected shape — mirroring `fetchTitleMetaByName`. The
 * error strings are written to be read by a person on the player page, not by a
 * log line.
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
  // The v2 API takes the query as JSON in the body. `query` is the title; the
  // year, season and episode sharpen it. A film sends no season/episode.
  const body: Record<string, unknown> = { query: title };
  if (query.year !== undefined) body.movieYear = query.year;
  if (query.season !== undefined && query.episode !== undefined) {
    body.episode = query.episode;
  }
  // The v2 API has no dedicated season field in the search body; the episode
  // number plus the title is what disambiguates. (Season is sent for clarity
  // and future-proofing; the API ignores unknown fields.)
  if (query.season !== undefined) body.season = query.season;

  try {
    const res = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Api-Key": apiKey,
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (res.status === 401) return { ok: false, error: "OpenSubtitles rejected the key" };
    if (res.status === 429) return { ok: false, error: "OpenSubtitles is rate-limiting — try again shortly" };
    if (!res.ok) return { ok: false, error: `OpenSubtitles unavailable (HTTP ${res.status})` };
    const parsed: unknown = await res.json();
    if (!isOsResponse(parsed)) return { ok: false, error: "Unexpected response from OpenSubtitles" };
    const subs = parsed.data?.subtitles ?? [];
    const hits: SubtitleHit[] = [];
    for (const sub of subs) {
      const attrs = sub.attributes;
      const id = attrs?.id != null ? String(attrs.id) : "";
      if (!id) continue;
      const { code, label } = parseLanguage(attrs?.languages);
      const features = featureSuffix(attrs?.features);
      const year = typeof attrs?.movieYear === "number" ? attrs.movieYear : undefined;
      const imdbId = attrs?.imdbID ? String(attrs.imdbID) : undefined;
      hits.push({
        id,
        filename: attrs?.fileName ?? "",
        language: code,
        label: label ? `${label}${features}` : features.trim() || "Subtitle",
        year,
        imdbId,
      });
    }
    // Most relevant first: the API already ranks by relevance, but a stable
    // secondary sort by language (English first) makes the list predictable when
    // relevance is a tie.
    hits.sort((a, b) => (a.language === "en" ? -1 : 0) - (b.language === "en" ? -1 : 0));
    return { ok: true, hits };
  } catch (err) {
    log.debug(`subtitles: failed to reach OpenSubtitles: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, error: "Couldn't reach OpenSubtitles" };
  }
}

/**
 * The direct download URL for one hit.
 *
 * The v2 API's `files[].url` is a short-lived signed URL. Rather than expose
 * the parsing here, the download ROUTE re-queries the API by id and follows the
 * URL server-side, so the browser never sees the signed URL (which is a
 * credential, like a debrid link) and never talks to OpenSubtitles directly.
 * This helper exists so the route has one place to ask "where are the bytes".
 */
export async function subtitleDownloadUrl(
  id: string,
  apiKey: string,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<string | null> {
  if (!apiKey || !id) return null;
  const fetchImpl = opts.fetchImpl ?? (fetch as FetchImpl);
  try {
    const res = await fetchImpl(`${ENDPOINT}/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "Api-Key": apiKey,
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) return null;
    const parsed: unknown = await res.json();
    if (!isOsResponse(parsed)) return null;
    const sub = parsed.data?.subtitles?.[0];
    const url = sub?.files?.[0]?.url;
    return url ?? null;
  } catch {
    return null;
  }
}
