// What the player page should offer when a file has no subtitles of its own,
// and how to present the results of a subtitle search.
//
// Pure and tested, for the reason every other *Model module here is: nothing in
// player.ts is reachable by a unit test, and "should we offer a search, and what
// do we show when it answers" are decisions about WHAT TO SHOW — exactly the
// kind of conditional CLAUDE.md keeps out of the wiring file.
//
// Bundled for the browser: no node:* imports. It may import from `src/util/`,
// the front-end-agnostic layer both front ends share — `npm run build` is what
// proves any such import is browser-safe.
import { parseRelease } from "../../util/release";
import type { SubtitleHitWire, SubtitleSearchResponse } from "../wire";

/**
 * The parsed release a subtitle search is built from.
 *
 * `null` when the name carries no title — a name that is only quality noise
 * gives nothing to search for, and the button stays hidden rather than firing
 * a search that is guaranteed to miss.
 */
export interface SubtitleSearchQuery {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
}

/**
 * The search query for a release name, or null when there is no title to search.
 *
 * A film sends title (+ year); an episode sends title + season + episode (+
 * year). A season pack (a season with no episode) has nothing to look up —
 * subtitles are per episode — so `shouldOfferSubtitleSearch` hides the button
 * for it, and the player page names a single episode's file instead.
 */
export function subtitleQueryFor(releaseName: string): SubtitleSearchQuery | null {
  const parsed = parseRelease(releaseName);
  if (!parsed || !parsed.title) return null;
  const q: SubtitleSearchQuery = { title: parsed.title };
  if (parsed.year !== undefined) q.year = parsed.year;
  if (parsed.season !== undefined) q.season = parsed.season;
  if (parsed.episode !== undefined) q.episode = parsed.episode;
  return q;
}

/**
 * The release name to search subtitles for: the torrent's name, unless the
 * file's own name pins down an episode that the torrent's does not.
 *
 * A season pack is named for the season ("Harrowgate.S03.1080p.WEB-DL") while
 * each file is named for its episode ("Harrowgate.S03E02.1080p.WEB-DL.mkv");
 * subtitles are per episode, so searching the torrent name would find nothing.
 * A single-file torrent's name is usually the better of the two (the file can be
 * a bare "movie.mkv"), hence the torrent name wins whenever the file adds nothing.
 */
export function subtitleReleaseNameFor(torrentName: string, filename: string): string {
  const fromFile = parseRelease(filename);
  const fromTorrent = parseRelease(torrentName);
  if (fromFile?.title && fromFile.episode !== undefined && fromTorrent?.episode === undefined) return filename;
  return torrentName || filename;
}

/**
 * Whether the player page should offer "Find subtitles" at all.
 *
 * All of these: the server says search is available; the file has no renderable
 * sibling subtitles (if it did, the search would be redundant); and the release
 * name parses to a title, and is not a bare season (subtitles are per episode,
 * so a season pack has nothing to look up).
 *
 * `hasRenderableSubs` is computed by the caller from `.info` — this module does
 * not take the whole `StreamInfoResponse` because the decision is really about
 * "is there anything to find", and the caller already knows the answer.
 */
export function shouldOfferSubtitleSearch(
  subtitlesConfigured: boolean,
  hasRenderableSubs: boolean,
  releaseName: string,
): boolean {
  if (!subtitlesConfigured) return false;
  if (hasRenderableSubs) return false;
  const query = subtitleQueryFor(releaseName);
  if (!query) return false;
  return !(query.season !== undefined && query.episode === undefined);
}

/** One row in the results list, shaped for the DOM. */
export interface SubtitleResultRow {
  id: string;
  label: string;
  filename: string;
  /** Two-letter language code, for the track's `srclang`; "" when unknown. */
  language: string;
  /** True for the first English hit only — floated to the top and marked. */
  preferred: boolean;
}

/**
 * The rows to show for a search response, or null when there is nothing to show.
 *
 * `null` covers the two non-list answers: `error` (the search failed — the
 * caller shows the message) and an empty `hits` list (nothing found — the caller says so). The split exists so the
 * "what to show" decision is testable in isolation from the DOM.
 */
export function subtitleResultRows(response: SubtitleSearchResponse): SubtitleResultRow[] | null {
  if (response.status === "ok" && response.hits && response.hits.length > 0) {
    // Only the FIRST English hit is "recommended": the proxy returns many
    // English files, and a badge on every one of them recommends nothing.
    const firstEnglish = response.hits.findIndex((h) => h.language === "en");
    return response.hits.map((h: SubtitleHitWire, i) => ({
      id: h.id,
      label: h.label,
      filename: h.filename,
      language: h.language,
      preferred: i === firstEnglish,
    }));
  }
  return null;
}

/**
 * What to say when a search returns no list.
 *
 * Written to be read on the player page — a one-line notice, not a log line.
 */
export function subtitleSearchNotice(response: SubtitleSearchResponse): string {
  if (response.status === "error") {
    return response.error ?? "Subtitle search failed.";
  }
  return "No subtitles found for this title.";
}
