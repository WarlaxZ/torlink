// Keyless subtitle search, through Stremio's public OpenSubtitles proxy.
//
// No key, no account, no quota for the user to manage: `opensubtitles-v3.strem.io`
// answers `GET /subtitles/<type>/<imdbId>.json` with a list of subtitles, each
// with a direct download URL that already serves UTF-8. It is the same data as
// OpenSubtitles, which is why it is the default and the OpenSubtitles API key is
// only an upgrade (see `index.ts`).
//
// It searches by IMDb id, not by title, so a title is first resolved to an id
// through Stremio's Cinemeta catalogue (`v3-cinemeta.strem.io`), also keyless —
// which means this works without an OMDb key too.
//
// UNOFFICIAL. Stremio could change or remove either endpoint. Every failure
// here is therefore a soft `{ ok: false }` (or no hits), and the caller falls
// back to the keyed API when one is configured.
//
// Imports only `src/util/net` (FetchImpl) and the logger, like `opensubtitles.ts`,
// so it is safe for the daemon and the web server alike.
import type { FetchImpl } from "../../util/net";
import { log } from "../../util/logger";
import { languageLabel, type SubtitleHit, type SubtitleQuery, type SubtitleSearchResult } from "./opensubtitles";

const SUBS_BASE = "https://opensubtitles-v3.strem.io/subtitles";
const CATALOG_BASE = "https://v3-cinemeta.strem.io/catalog";
/** Cap on rows returned: the proxy lists every language, often hundreds. */
const MAX_HITS = 30;

/** ISO 639-2 (what the proxy returns) to the two-letter codes used everywhere else. */
const ISO3_TO_2: Record<string, string> = {
  eng: "en", spa: "es", por: "pt", pob: "pt", fre: "fr", fra: "fr", ger: "de", deu: "de",
  ita: "it", dut: "nl", nld: "nl", pol: "pl", rus: "ru", jpn: "ja", kor: "ko", chi: "zh",
  zho: "zh", ara: "ar", swe: "sv", dan: "da", nor: "no", fin: "fi", tur: "tr",
};

/**
 * Whether `id` is a download URL this module may fetch: https, on a
 * `*.strem.io` host. A hit's id IS its URL, and the id comes back from the
 * browser, so without this check the download route would fetch whatever URL a
 * caller sent it.
 */
export function isStremioDownloadUrl(id: string): boolean {
  try {
    const u = new URL(id);
    return u.protocol === "https:" && /^[a-z0-9-]+\.strem\.io$/.test(u.hostname);
  } catch {
    return false;
  }
}

interface CinemetaMeta {
  id?: unknown;
  imdb_id?: unknown;
  name?: unknown;
  releaseInfo?: unknown;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * The IMDb id for a title, or null. Only an exact name match counts (year
 * breaks a tie): the catalogue's first result for a title it doesn't have is a
 * different film, and subtitles for the wrong film are worse than none.
 */
export async function findImdbId(
  query: SubtitleQuery,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<string | null> {
  const fetchImpl = opts.fetchImpl ?? (fetch as FetchImpl);
  const type = query.season !== undefined ? "series" : "movie";
  const url = `${CATALOG_BASE}/${type}/top/search=${encodeURIComponent(query.title.trim())}.json`;
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const metas = typeof body === "object" && body !== null ? (body as { metas?: unknown }).metas : null;
    if (!Array.isArray(metas)) return null;
    const rows = (metas as CinemetaMeta[]).filter(
      (m) => typeof (m.imdb_id ?? m.id) === "string" && /^tt\d+$/.test(String(m.imdb_id ?? m.id)),
    );
    const want = norm(query.title);
    const named = rows.filter((m) => typeof m.name === "string" && norm(m.name) === want);
    const yeared =
      query.year === undefined
        ? undefined
        : named.find((m) => typeof m.releaseInfo === "string" && m.releaseInfo.startsWith(String(query.year)));
    const pick = yeared ?? named[0];
    return pick ? String(pick.imdb_id ?? pick.id) : null;
  } catch (err) {
    log.debug(`subtitles: title lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

interface StremioSub {
  id?: unknown;
  url?: unknown;
  lang?: unknown;
  subtitleFileName?: unknown;
  movieReleaseName?: unknown;
}

/** Search the keyless proxy. Empty `hits` (not an error) when nothing matched. */
export async function searchStremio(
  query: SubtitleQuery,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<SubtitleSearchResult> {
  const title = query.title.trim();
  if (!title) return { ok: false, error: "No title to search for" };
  const isEpisode = query.season !== undefined;
  // A season pack names a season but no episode, and the proxy is per-episode.
  if (isEpisode && query.episode === undefined) return { ok: true, hits: [] };

  const imdbId = await findImdbId(query, opts);
  if (!imdbId) return { ok: true, hits: [] };

  const path = isEpisode
    ? `series/${imdbId}:${query.season}:${query.episode}`
    : `movie/${imdbId}`;
  const fetchImpl = opts.fetchImpl ?? (fetch as FetchImpl);
  try {
    const res = await fetchImpl(`${SUBS_BASE}/${path}.json`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) return { ok: false, error: `Subtitle service unavailable (HTTP ${res.status})` };
    const body: unknown = await res.json();
    const subs = typeof body === "object" && body !== null ? (body as { subtitles?: unknown }).subtitles : null;
    if (!Array.isArray(subs)) return { ok: false, error: "Unexpected response from the subtitle service" };
    const hits: SubtitleHit[] = [];
    for (const sub of subs as StremioSub[]) {
      if (typeof sub.url !== "string" || !isStremioDownloadUrl(sub.url)) continue;
      const raw = typeof sub.lang === "string" ? sub.lang.toLowerCase() : "";
      const language = ISO3_TO_2[raw] ?? raw;
      hits.push({
        id: sub.url,
        filename:
          (typeof sub.subtitleFileName === "string" && sub.subtitleFileName) ||
          (typeof sub.movieReleaseName === "string" && sub.movieReleaseName) ||
          "",
        language,
        label: language ? languageLabel(language) : "Subtitle",
        imdbId,
      });
    }
    // English first, then the proxy's own order (Array#sort is stable).
    hits.sort((a, b) => Number(b.language === "en") - Number(a.language === "en"));
    return { ok: true, hits: hits.slice(0, MAX_HITS) };
  } catch (err) {
    log.debug(`subtitles: failed to reach the subtitle service: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, error: "Couldn't reach the subtitle service" };
  }
}
