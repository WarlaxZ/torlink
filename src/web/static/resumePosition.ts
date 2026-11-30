// Where a browser player left off, so reopening the same file resumes rather
// than starting at zero.
//
// Pure and tested, for the reason every other *Model module here is: nothing in
// player.ts is reachable by a unit test, and "should we resume, and to where" is
// a decision about WHAT TO DO — exactly the kind of conditional CLAUDE.md keeps
// out of the wiring file.
//
// Bundled for the browser: no node:* imports. `localStorage` is a global in both
// runtimes (the tests stub it), so it is fair game and is what persists the
// position across page loads.
//
// WHY LOCALSTORAGE AND NOT THE SERVER. A resume position is per-device: the
// phone you watched on half an hour ago should not make the laptop restart at
// the same minute, and two tabs on one machine sharing one position would be
// wrong. It is also ephemeral — a position for a session that has been reaped
// is useless — so it belongs in the browser's own storage, not in the
// continue-watching history the server keeps (which records the high-water
// episode, a different thing). The TUI cannot do this at all: it launches
// mpv/iina/VLC and reads no position back from them, which is the gap the
// README names. This closes it for the one player torlink actually controls.
//
// The key is the file's identity, NOT the session id. A session id is a random
// UUID minted per stream and reaped when idle; the same file streamed twice has
// two different ids. `infoHash:filename` is stable across sessions and across
// machines (it is what identifies a release everywhere else in this codebase),
// so a position survives the session that created it.

const STORAGE_KEY = "torlnk.resume";

/** One remembered position: how far into one file, in seconds. */
interface ResumeEntry {
  /** Seconds into the file. */
  time: number;
  /** Total duration in seconds, when known — used to detect "watched". */
  duration: number;
  /** Epoch ms of the last save, so a stale position can be dropped. */
  savedAt: number;
}

/** The whole store: a map from a stable file key to its entry. */
type ResumeStore = Record<string, ResumeEntry>;

/**
 * The stable key for a file: `infoHash:filename`.
 *
 * Both halves come from the `.files` response, which the player page already
 * fetches. An empty infoHash (a session the registry has reaped, or a cold
 * link) yields "", which callers treat as "no key, nothing to resume".
 */
export function resumeKey(infoHash: string, filename: string): string {
  if (!infoHash || !filename) return "";
  return `${infoHash}:${filename}`;
}

/**
 * How long a remembered position stays worth resuming to.
 *
 * Generous: a position from yesterday is still useful. The point of the bound
 * is not freshness but bounding the store — without it, every file ever played
 * on this browser would accumulate an entry forever.
 */
const RESUME_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * A position within this fraction of the end counts as "finished", and a
 * finished file restarts from the beginning rather than resuming to its last
 * second. 0.95: the last five percent of a film is credits, and nobody wants to
 * open a film they have seen and land in the middle of them.
 */
const FINISHED_FRACTION = 0.95;

/**
 * Whether a remembered position should be resumed to.
 *
 * `null` means "start from the beginning". The rules, in order:
 * - no entry, or a stale one (older than the TTL) → null.
 * - a position at or past the finished line → null (it was watched).
 * - a position under a few seconds → null (you barely started; restarting is
 *   less jarring than resuming to 2s in).
 * - otherwise → the position, clamped to a sane range.
 */
export function shouldResume(
  entry: ResumeEntry | undefined,
  now: number,
): number | null {
  if (!entry) return null;
  if (now - entry.savedAt > RESUME_TTL_MS) return null;
  if (entry.duration > 0 && entry.time >= entry.duration * FINISHED_FRACTION) return null;
  if (entry.time < 3) return null;
  // Clamp: never resume past the end, never before the start.
  const t = Math.max(0, entry.time);
  if (entry.duration > 0) return Math.min(t, entry.duration);
  return t;
}

function readStore(): ResumeStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as ResumeStore;
  } catch {
    // Storage blocked, or a corrupt value: an empty store, not a crash. The
    // player must still play; a lost resume position is a minor inconvenience,
    // a thrown exception is a blank page.
    return {};
  }
}

function writeStore(store: ResumeStore): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* storage full or blocked: the position is simply not remembered */
  }
}

/**
 * Remember how far into a file the user got.
 *
 * Called from the player on a throttled `timeupdate` and on `pagehide`.
 * `duration` may be 0 when the metadata has not landed yet; the entry is still
 * stored (the time is the useful part) and `shouldResume` handles a missing
 * duration by clamping only the lower bound.
 */
export function saveResumePosition(
  infoHash: string,
  filename: string,
  time: number,
  duration: number,
  now: number,
): void {
  const key = resumeKey(infoHash, filename);
  if (!key) return;
  const store = readStore();
  store[key] = { time, duration, savedAt: now };
  // Bound the store: drop entries past the TTL, then cap the count so a
  // browser that has played hundreds of files does not grow the value without
  // limit. Newest first, keep the most recent 200.
  const fresh = Object.entries(store)
    .filter(([, e]) => now - e.savedAt <= RESUME_TTL_MS)
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, 200);
  writeStore(Object.fromEntries(fresh));
}

/**
 * The position to resume to for a file, or null.
 *
 * Reads the store and applies `shouldResume`. The split exists so the decision
 * is testable in isolation from `localStorage`.
 */
export function loadResumePosition(
  infoHash: string,
  filename: string,
  now: number,
): number | null {
  const key = resumeKey(infoHash, filename);
  if (!key) return null;
  return shouldResume(readStore()[key], now);
}

/**
 * Forget a file's position — called when playback reaches the end, so a
 * finished film does not resume to its last frame next time it is opened.
 */
export function clearResumePosition(infoHash: string, filename: string): void {
  const key = resumeKey(infoHash, filename);
  if (!key) return;
  const store = readStore();
  if (!(key in store)) return;
  delete store[key];
  writeStore(store);
}
