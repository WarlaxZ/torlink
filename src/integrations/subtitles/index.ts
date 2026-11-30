// The one entry point both front ends use for subtitles.
//
// Keyless first (Stremio's proxy, see `stremio.ts`), then the OpenSubtitles API
// when the user has set a key and the keyless search found nothing or failed.
// Downloads route on the hit's id: a keyless hit's id is its own `*.strem.io`
// URL; an OpenSubtitles hit's id is a numeric file id needing key + login.
import type { FetchImpl } from "../../util/net";
import {
  searchSubtitles,
  subtitleDownloadUrl,
  type SubtitleLogin,
  type SubtitleQuery,
  type SubtitleSearchResult,
} from "./opensubtitles";
import { isStremioDownloadUrl, searchStremio } from "./stremio";

export type { SubtitleHit, SubtitleLogin, SubtitleQuery, SubtitleSearchResult } from "./opensubtitles";

/** Search for subtitles. `apiKey` is optional: "" means keyless only. */
export async function findSubtitles(
  query: SubtitleQuery,
  apiKey: string,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<SubtitleSearchResult> {
  const keyless = await searchStremio(query, opts);
  if (keyless.ok && keyless.hits.length > 0) return keyless;
  if (!apiKey) return keyless;
  const keyed = await searchSubtitles(query, apiKey, opts);
  // Both came up empty or failed: prefer the keyed answer, it is the more specific.
  return keyed;
}

export type SubtitleDownload = { ok: true; url: string } | { ok: false; status: number; error: string };

/** Resolve a hit id to a URL to fetch, or say why not. */
export async function resolveSubtitleDownload(
  id: string,
  apiKey: string,
  login: SubtitleLogin | null,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<SubtitleDownload> {
  if (id.startsWith("https://") || id.startsWith("http://")) {
    return isStremioDownloadUrl(id)
      ? { ok: true, url: id }
      : { ok: false, status: 400, error: "not a subtitle id" };
  }
  if (!apiKey) return { ok: false, status: 400, error: "no OpenSubtitles key configured" };
  if (!login) {
    return {
      ok: false,
      status: 400,
      error: "downloading from OpenSubtitles needs an account: set subtitleUsername and subtitlePassword in the config",
    };
  }
  const url = await subtitleDownloadUrl(id, apiKey, login, opts);
  return url ? { ok: true, url } : { ok: false, status: 404, error: "subtitle not found" };
}
