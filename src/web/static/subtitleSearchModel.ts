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
 * year). A season pack (a season with no episode) sends the season but no
 * episode — OpenSubtitles indexes per-episode, so a season pack searches as the
 * show plus its season, and the user picks the episode from the results.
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
 * Whether the player page should offer "Find subtitles" at all.
 *
 * Three conditions, all of them: the server has a key configured (otherwise the
 * search would only be told "no-key"), the file has no renderable sibling
 * subtitles (if it did, the search would be redundant), and the release name
 * parses to a title (otherwise there is nothing to search for).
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
  return subtitleQueryFor(releaseName) !== null;
}

/** One row in the results list, shaped for the DOM. */
export interface SubtitleResultRow {
  id: string;
  label: string;
  filename: string;
  /** True when this is the English hit — floated to the top and marked. */
  preferred: boolean;
}

/**
 * The rows to show for a search response, or null when there is nothing to show.
 *
 * `null` covers the three non-list answers: `no-key` (the feature is off),
 * `error` (the search failed — the caller shows the message), and an empty
 * `hits` list (nothing found — the caller says so). The split exists so the
 * "what to show" decision is testable in isolation from the DOM.
 */
export function subtitleResultRows(response: SubtitleSearchResponse): SubtitleResultRow[] | null {
  if (response.status === "ok" && response.hits && response.hits.length > 0) {
    return response.hits.map((h: SubtitleHitWire) => ({
      id: h.id,
      label: h.label,
      filename: h.filename,
      preferred: h.language === "en",
    }));
  }
  return null;
}

/**
 * What to say when a search returns no list.
 *
 * Written to be read on the player page — a one-line notice, not a log line.
 * `no-key` points at the terminal (where the key is set), because the browser
 * deliberately cannot enter credentials.
 */
export function subtitleSearchNotice(response: SubtitleSearchResponse): string {
  if (response.status === "no-key") {
    return "Subtitle search needs an API key — add one under Settings in the terminal.";
  }
  if (response.status === "error") {
    return response.error ?? "Subtitle search failed.";
  }
  return "No subtitles found for this title.";
}
