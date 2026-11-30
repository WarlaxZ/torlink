// The one entry point both front ends use for subtitles.
//
// Keyless first (Stremio's proxy, see `stremio.ts`), then the OpenSubtitles API
// when the user has set a key and the keyless search found nothing or failed.
// Downloads route on the hit's id: a keyless hit's id is its own `*.strem.io`
// URL; an OpenSubtitles hit's id is a numeric file id needing key + login.
import { torlinkFetch, USER_AGENT, type FetchImpl } from "../../util/net";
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

/** A subtitle is at most a few MiB; anything bigger is not one. */
export const MAX_SUBTITLE_DOWNLOAD_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/**
 * Whether `url` may be fetched as a subtitle: https, on a named host (no IP
 * literal, no localhost). The URL came from a third party (the keyless proxy's
 * list, or OpenSubtitles' download link) and the fetch runs on the user's
 * machine, so a redirect to a LAN or loopback address must not be followed.
 */
function isPublicHttpsUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
  if (host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) return false;
  return host.includes(".");
}

export type SubtitleBytes = { ok: true; bytes: Uint8Array } | { ok: false; error: string };

/**
 * Download a subtitle with a hard size cap and a checked redirect chain.
 *
 * Redirects are followed by hand so every hop is re-checked (`fetch` would
 * follow one to anywhere), and the body is read as a stream and abandoned the
 * moment it passes the cap, so a huge or endless response cannot fill memory
 * before a size check runs.
 */
export async function fetchSubtitleBytes(
  url: string,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number; maxBytes?: number } = {},
): Promise<SubtitleBytes> {
  const fetchImpl = opts.fetchImpl ?? torlinkFetch;
  const maxBytes = opts.maxBytes ?? MAX_SUBTITLE_DOWNLOAD_BYTES;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let parsed: URL;
      try {
        parsed = new URL(current);
      } catch {
        return { ok: false, error: "bad subtitle address" };
      }
      if (!isPublicHttpsUrl(parsed)) return { ok: false, error: "subtitle address not allowed" };
      const res = await fetchImpl(parsed.toString(), {
        redirect: "manual",
        signal,
        headers: { "User-Agent": USER_AGENT },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) return { ok: false, error: "could not fetch subtitle" };
        current = new URL(location, parsed).toString();
        continue;
      }
      if (!res.ok) return { ok: false, error: "could not fetch subtitle" };
      const declared = Number(res.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, error: "subtitle too large" };
      const reader = res.body?.getReader();
      if (!reader) return { ok: false, error: "could not fetch subtitle" };
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          return { ok: false, error: "subtitle too large" };
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.length;
      }
      return { ok: true, bytes };
    }
    return { ok: false, error: "too many redirects" };
  } catch {
    return { ok: false, error: "could not fetch subtitle" };
  }
}
