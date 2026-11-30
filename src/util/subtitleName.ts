/**
 * A safe file name (no extension) for a subtitle saved next to a download.
 *
 * `filename` comes from a remote index and is not trusted: it can carry path
 * separators (`../../x`), control characters, or nothing at all. Only the last
 * path segment is kept, separators and control characters are dropped, a
 * subtitle extension is stripped, and the length is capped. An empty result
 * falls back to `fallback`.
 */
export function safeSubtitleBase(filename: string, fallback: string): string {
  const lastSegment = filename.split(/[\\/]/).pop() ?? "";
  const cleaned = lastSegment
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "")
    .replace(/\.(srt|vtt|ass|ssa|sub)$/i, "")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 120)
    .trim();
  return cleaned || safeFallback(fallback);
}

function safeFallback(fallback: string): string {
  const cleaned = fallback.replace(/[\u0000-\u001f\u007f<>:"|?*\\/]/g, "").replace(/^\.+/, "").trim().slice(0, 60);
  return cleaned || "subtitle";
}
