// DOM binding for the player page. Every decision it makes lives in
// playerModel.ts, which is pure and unit-tested; this file is wiring only, and
// is kept boring on purpose so that reading it is enough to know what reaches
// the page.
//
// Bundled for the browser: nothing from node:*. Types from `../wire.ts` are
// fair game (they are erased at build time) and so is `src/util/`, the layer
// both front ends share — `npm run build` is what proves any such import is
// browser-safe, following transitive imports where a grep cannot.
//
// SAME HARD RULE AS app.ts: every node here is built with createElement and
// filled with textContent. The filename comes out of a torrent — i.e. from
// whoever made it — and there is no innerHTML, insertAdjacentHTML or
// document.write in this file, and there must never be one.
import {
  PLAYBACK_STALL_MS,
  STALL_MS,
  absoluteUrl,
  chooseSource,
  detectPlatform,
  fallbackMessage,
  filesPath,
  infoPath,
  interruptedNotice,
  parsePlayerLocation,
  playlistPath,
  primaryAction,
  restPlaylistPath,
  routeFailure,
  streamPath,
  vlcLinks,
  type FallbackReason,
  type PlayerTarget,
} from "./playerModel";
import { clipboardPorts, copyNotice, copyText } from "./copyText";
import type { MediaFacts } from "../../util/playability";
import { mountHls } from "./hlsMount";
import { breadcrumbFor, escapeRoutes, upNextView, type EpisodeRow } from "./upNext";
import { authHeadersFor, readStoredToken } from "./token";
import { backTarget, readReturn } from "./returnTo";
import {
  createTrackFailureTracker,
  embeddedNotice,
  subtitleDownload,
  subtitleTracks,
  type TrackSpec,
} from "./subtitleModel";
import {
  castButtonView,
  castControls,
  castStatusLine,
  castSubtitleIndex,
  type CastControl,
} from "./castModel";
import {
  clearResumePosition,
  loadResumePosition,
  saveResumePosition,
} from "./resumePosition";
import {
  shouldOfferSubtitleSearch,
  subtitleQueryFor,
  subtitleReleaseNameFor,
  subtitleResultRows,
  subtitleSearchNotice,
} from "./subtitleSearchModel";
import type {
  CastDevicesResponse,
  CastStatusResponse,
  LibraryRequest,
  StreamFilesResponse,
  StreamInfoResponse,
  SubtitleSearchResponse,
} from "../wire";

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const backLink = el<HTMLAnchorElement>("back");
const breadcrumb = el<HTMLParagraphElement>("breadcrumb");
const nameLabel = el<HTMLParagraphElement>("file-name");
const stage = el<HTMLDivElement>("stage");
const actions = el<HTMLDivElement>("actions");
const notice = el<HTMLParagraphElement>("notice");
const episodes = el<HTMLDivElement>("episodes");
const subtitleResults = el<HTMLDivElement>("subtitle-results");
const NOTICE_MS = 4000;

let noticeTimer: ReturnType<typeof setTimeout> | null = null;

// ---- resume position --------------------------------------------------------
//
// The browser player is the one torlink actually controls, so it is the one
// that can remember where the user left off and resume to it. The decision
// logic lives in resumePosition.ts (pure, tested); this is the wiring — which
// events save, and when the saved position is applied to a freshly mounted
// element.
//
// Two halves must both be known before a resume can happen: the <video>
// element (created after .info answers) and the file's stable identity
// (infoHash + filename, from .files, which lands in parallel). Whichever
// arrives second calls `applyResume`, which seeks if there is a position to
// resume to. A cold-opened link with no .files simply never resumes, which is
// the honest answer — there is no stable key without the infoHash.

/** The <video> currently on screen, so a resume can be applied to it. */
let resumeVideo: HTMLVideoElement | null = null;
/** The file's stable identity, from .files. Empty until it lands. */
let resumeIdentity: { infoHash: string; filename: string } | null = null;
/** True once a resume has been attempted for the current element. */
let resumeApplied = false;
/** The last time a position was saved, so timeupdate does not write every frame. */
let lastSaveAt = 0;
const RESUME_SAVE_INTERVAL_MS = 5_000;

/** Save the current position, throttled. Called from timeupdate. */
function saveCurrentPosition(video: HTMLVideoElement): void {
  if (!resumeIdentity) return;
  const now = Date.now();
  if (now - lastSaveAt < RESUME_SAVE_INTERVAL_MS) return;
  lastSaveAt = now;
  saveResumePosition(
    resumeIdentity.infoHash,
    resumeIdentity.filename,
    video.currentTime,
    video.duration || 0,
    now,
  );
}

/**
 * Apply a remembered position to a freshly mounted element, if there is one.
 *
 * Called when the second of {video, identity} becomes known. The seek is
 * deferred to `loadedmetadata` when the duration is not yet available, because
 * setting currentTime before the element knows its length can be dropped by
 * some browsers. A position that `loadResumePosition` reports as null means
 * "start from the beginning", which is the default and needs no action.
 */
function applyResume(video: HTMLVideoElement): void {
  if (resumeApplied || !resumeIdentity) return;
  resumeApplied = true;
  const target = loadResumePosition(
    resumeIdentity.infoHash,
    resumeIdentity.filename,
    Date.now(),
  );
  if (target === null) return;
  const seek = (): void => {
    // A second element may have taken the stage since this was scheduled;
    // only seek the one that is still on screen.
    if (resumeVideo !== video) return;
    video.currentTime = target;
  };
  if (video.readyState >= 1 && Number.isFinite(video.duration)) {
    seek();
  } else {
    video.addEventListener("loadedmetadata", seek, { once: true });
  }
}

/** Both halves known now: try to resume. */
function maybeApplyResume(): void {
  if (resumeVideo) applyResume(resumeVideo);
}

// A page that is hidden or closed mid-playback saves its position one last
// time, so the five-second throttle does not lose the final stretch. `pagehide`
// fires on close and on bfcache entry; `visibilitychange` covers a tab that is
// backgrounded for a long time. Both are best-effort and silent.
function saveOnLeave(): void {
  if (resumeVideo && resumeIdentity && !Number.isNaN(resumeVideo.currentTime)) {
    saveResumePosition(
      resumeIdentity.infoHash,
      resumeIdentity.filename,
      resumeVideo.currentTime,
      resumeVideo.duration || 0,
      Date.now(),
    );
  }
}
window.addEventListener("pagehide", saveOnLeave);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveOnLeave();
});

// ---- subtitle search --------------------------------------------------------
//
// A file that ships no subtitles of its own can still be searched for some,
// (keyless, via the server), unless the server turns the feature off. The decision logic lives in
// subtitleSearchModel.ts (pure, tested); this is the wiring — when the button
// appears, what the search sends, and how a picked result becomes a <track>.
//
// The whole feature is gated on the bearer token, for the reason recordPlayed
// is: a cold-opened player link (a phone handed a URL) holds the session
// capability but not the server's token, and /api/subtitles/* needs the token
// to reach the server's subtitle search. Without a token there is no button,
// which is the honest answer — the page cannot search what it cannot reach.

/** Whether the server offers subtitle search. Fetched best-effort. */
let subtitlesConfigured = false;
/** The release name, from .files — what the search query is parsed from. */
let subtitleReleaseName = "";
/** Whether the current file has renderable sibling subtitles, from .info. */
let subtitleHasRenderable = true;
/** The <video> a picked subtitle is attached to. */
let subtitleVideo: HTMLVideoElement | null = null;
/** Set once .info has decided the file plays in the browser (a video will exist). */
let subtitleStageReady = false;
/** The <track> and blob URL of the last searched-for subtitle, replaced on the next pick. */
let searchedTrack: { el: HTMLTrackElement; url: string } | null = null;
/** True once the "Find subtitles" button has been added, so the two callers
 *  (.info and .files, which land in either order) do not add it twice. */
let subtitleButtonOffered = false;

/**
 * Fetch /api/sources to learn whether subtitle search is configured.
 *
 * Best-effort and silent: a failure (offline, no token, an older server) leaves
 * the flag false, which hides the button. That is the right degradation — a
 * page that cannot confirm the feature is on should not offer it.
 */
async function fetchSubtitlesConfigured(): Promise<void> {
  const token = readStoredToken();
  if (!token) return; // no token, no /api/ access, no button
  try {
    const res = await fetch("/api/sources", { headers: authHeadersFor(token) });
    if (!res.ok) return;
    const body = (await res.json()) as { subtitlesConfigured?: boolean };
    subtitlesConfigured = body.subtitlesConfigured === true;
    // This may be the last of the three facts the button needs (the other two
    // came from .info and .files, which may have landed first). Offer now; the
    // latch in maybeOfferSubtitleSearch makes this safe to call from any of the
    // three callers.
    maybeOfferSubtitleSearch();
  } catch {
    /* offline or an older server: the button stays hidden */
  }
}

/**
 * Render the subtitle search results, or a notice when there are none.
 *
 * A list of buttons, one per hit; the English hit is marked and floated to the
 * top (the model already sorted it first). Clicking one downloads the WebVTT
 * through the server and attaches it as a <track> on the current video.
 */
function renderSubtitleResults(response: SubtitleSearchResponse): void {
  const rows = subtitleResultRows(response);
  if (rows === null) {
    // No list: a no-key, an error, or an empty result. Say which, and clear any
    // previous list so a second search does not stack under the first.
    subtitleResults.replaceChildren();
    const p = document.createElement("p");
    p.className = "subtitle-results-heading";
    p.textContent = subtitleSearchNotice(response);
    subtitleResults.append(p);
    subtitleResults.hidden = false;
    return;
  }
  const nodes: HTMLElement[] = [];
  const heading = document.createElement("p");
  heading.className = "subtitle-results-heading";
  heading.textContent = "subtitles found";
  nodes.push(heading);
  for (const row of rows) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = row.preferred ? "subtitle-row is-preferred" : "subtitle-row";
    if (row.preferred) {
      const badge = document.createElement("span");
      badge.className = "subtitle-badge";
      badge.textContent = "recommended";
      b.append(badge);
    }
    b.append(document.createTextNode(row.label));
    if (row.filename) {
      // The release the subtitle was made for: what tells two "English" rows
      // apart, so it is shown, not hidden in a tooltip. textContent, as ever.
      const detail = document.createElement("span");
      detail.className = "subtitle-detail";
      detail.textContent = row.filename;
      b.append(detail);
    }
    b.title = row.filename;
    b.addEventListener("click", () => {
      void attachSubtitle(row.id, row.label, row.language);
    });
    nodes.push(b);
  }
  subtitleResults.replaceChildren(...nodes);
  subtitleResults.hidden = false;
}

/**
 * Download one subtitle as WebVTT and attach it as a <track>.
 *
 * The download goes through the server (/api/subtitles/download?id=…), which
 * fetches the subtitle and converts SRT to WebVTT — the browser never sees the
 * upstream URL and never talks to the subtitle provider directly. On
 * success the track is added to the current video and selected, so the user
 * sees the subtitles immediately rather than hunting for them in the menu.
 */
async function attachSubtitle(id: string, label: string, language: string): Promise<void> {
  const token = readStoredToken();
  if (!token) return;
  showNotice(`Loading ${label} subtitles…`);
  try {
    const res = await fetch(`/api/subtitles/download?id=${encodeURIComponent(id)}`, {
      headers: authHeadersFor(token),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      showNotice(body?.error ?? "Could not load that subtitle.", { persist: true });
      return;
    }
    const vtt = await res.text();
    const blob = new Blob([vtt], { type: "text/vtt" });
    const url = URL.createObjectURL(blob);
    if (subtitleVideo) {
      const track = document.createElement("track");
      track.kind = "subtitles";
      track.src = url;
      track.label = label;
      track.srclang = language;
      // Picking a second result replaces the first rather than stacking two sets
      // of captions on screen. Only the previous SEARCHED track goes: the file's
      // own subtitle tracks are the user's to switch in the video menu.
      if (searchedTrack) {
        searchedTrack.el.remove();
        URL.revokeObjectURL(searchedTrack.url);
      }
      subtitleVideo.append(track);
      searchedTrack = { el: track, url };
      // Select the new track so the subtitles appear at once.
      track.track.mode = "showing";
      hideNotice();
    } else {
      URL.revokeObjectURL(url);
    }
  } catch {
    showNotice("Could not load that subtitle.", { persist: true });
  }
}

/**
 * Offer the "Find subtitles" button, when the conditions are met.
 *
 * Called from BOTH the .info handler and the .files handler, because the
 * decision needs facts from both and they land in either order. The
 * `subtitleButtonOffered` latch makes it idempotent: whichever caller runs
 * second finds the button already there and does nothing. A page where one of
 * the two never lands (offline, a 401) simply never offers the button, which
 * is the honest answer.
 */
function maybeOfferSubtitleSearch(): void {
  if (subtitleButtonOffered) return;
  // Not until .info has said whether the file plays here and has subtitles of its own.
  if (!subtitleStageReady) return;
  if (!shouldOfferSubtitleSearch(subtitlesConfigured, subtitleHasRenderable, subtitleReleaseName)) {
    return;
  }
  subtitleButtonOffered = true;
  const b = button("Find subtitles", () => {
    void runSubtitleSearch();
  });
  actions.append(b);
}

/** Run the search and render the answer. */
async function runSubtitleSearch(): Promise<void> {
  const token = readStoredToken();
  if (!token) return;
  const query = subtitleQueryFor(subtitleReleaseName);
  if (!query) return;
  showNotice("Searching for subtitles…");
  try {
    const res = await fetch("/api/subtitles/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeadersFor(token) },
      body: JSON.stringify(query),
    });
    if (!res.ok) {
      showNotice("Subtitle search failed.", { persist: true });
      return;
    }
    const response = (await res.json()) as SubtitleSearchResponse;
    hideNotice();
    renderSubtitleResults(response);
  } catch {
    showNotice("Could not reach torlnk.", { persist: true });
  }
}

/**
 * `persist` for a notice the user must still be able to read after they look
 * back at the screen. Most copy-button notices are acknowledgements of
 * something the user just did and self-clear — the exception is the one that
 * asks the user to copy the revealed field by hand, which is an instruction
 * rather than an acknowledgement and outlives its four seconds. A stream that
 * died mid-playback is not an acknowledgement either, and
 * a four-second explanation of a video that is going to stay frozen is worse
 * than none — they would be left with the silence this notice exists to break.
 */
function showNotice(message: string, opts: { persist?: boolean } = {}): void {
  notice.textContent = message;
  notice.hidden = false;
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = null;
  if (opts.persist === true) return;
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    notice.hidden = true;
  }, NOTICE_MS);
}

function hideNotice(): void {
  if (noticeTimer !== null) clearTimeout(noticeTimer);
  noticeTimer = null;
  notice.hidden = true;
  notice.textContent = "";
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

/**
 * The last resort when the browser refuses to copy on the page's behalf: the
 * URL, in a field, already selected, so ⌘C or Ctrl+C finishes the job.
 *
 * It lives inside `actions` so that the per-target `replaceChildren` clears it;
 * a stale URL left under a different file would be worse than no field at all.
 */
let manualField: HTMLInputElement | null = null;

function revealManualCopy(url: string): void {
  if (manualField === null) {
    manualField = document.createElement("input");
    manualField.type = "text";
    manualField.className = "manual-copy";
    manualField.readOnly = true;
    manualField.setAttribute("aria-label", "Stream URL");
    actions.append(manualField);
  }
  // A property assignment, not markup.
  manualField.value = url;
  manualField.focus();
  manualField.select();
  // iOS ignores select() on a readonly field by itself.
  manualField.setSelectionRange(0, url.length);
}

function clearManualCopy(): void {
  manualField?.remove();
  manualField = null;
}

function linkButton(label: string, href: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.className = "button-link";
  a.textContent = label;
  // `href` is a property assignment, not markup, and every value that reaches
  // it was built by playerModel.ts from an encoded origin and capability.
  a.href = href;
  return a;
}

/**
 * Replace the player with an honest explanation.
 *
 * Called for a container the browser cannot demux (before any element is
 * created), for a decode error, and for a stall. Deliberately destructive: the
 * `<video>` is removed rather than hidden, so nothing keeps buffering a file
 * that is not going to play and no black rectangle is left behind it.
 */
function showFallback(
  reason: FallbackReason,
  filename: string,
  facts?: MediaFacts,
  info: StreamInfoResponse | null = null,
): void {
  const card = document.createElement("div");
  card.className = "card fallback";

  const title = document.createElement("h2");
  title.textContent = "This one needs a real player";

  const body = document.createElement("p");
  body.className = "fallback-body";
  // `facts` is what the server actually probed. Passing it turns "most releases
  // are MKV with HEVC or DTS audio" into the codec this file really carries,
  // which is the difference between a message you can act on and one you can
  // only accept.
  body.textContent = fallbackMessage(reason, filename, facts);

  card.append(title, body);

  // The subtitles the file carries, when it has any. A card that says "open
  // this elsewhere" and then does not mention the three subtitle tracks inside
  // is the exact gap this feature exists to close. It sits above the escape
  // routes below because it is about THIS file — the links are about leaving it.
  const subs = embeddedNotice(info);
  if (subs) {
    const line = document.createElement("p");
    line.className = "fallback-subs";
    line.textContent = subs;
    card.append(line);
  }

  // TWO WAYS OUT, because this card is the end of the most common journey
  // through the app and it used to be a cul-de-sac that blamed the browser.
  // Both are ordinary links to the dashboard, so they work on a phone that
  // holds this session's capability and no bearer token.
  const outs = escapeRoutes(filename);
  if (outs.length > 0) {
    const nav = document.createElement("p");
    nav.className = "fallback-outs";
    for (const out of outs) {
      const a = document.createElement("a");
      a.textContent = out.label;
      a.href = out.href;
      nav.append(a);
    }
    card.append(nav);
  }

  stage.replaceChildren(card);
  // The <video> is gone, so there is nothing for a stopped cast to resume. The
  // cast button itself stays: a file the browser refuses is often one the
  // television takes (an mp4 carrying AC3), which is the point of two profiles.
  castVideo = null;
  renderCast();
}

function createVideo(): HTMLVideoElement {
  const video = document.createElement("video");
  // Recorded so a cast can pause it and a stopped cast can resume it. One place,
  // because every path onto the stage comes through here.
  castVideo = video;
  // Also the element a resume position is saved from and applied to. Reset the
  // "applied" latch so a second file in the same tab (the up-next list) gets its
  // own resume attempt rather than inheriting the first file's.
  resumeVideo = video;
  resumeApplied = false;
  // And the element a searched-for subtitle is attached to, when one is picked.
  subtitleVideo = video;
  video.className = "player";
  video.controls = true;
  video.autoplay = true;
  video.playsInline = true;
  // "metadata", not "auto": the browser should discover the duration and the
  // first frame — which is exactly what tells us whether it can play this at
  // all — without pulling the whole file through the proxy behind it.
  video.preload = "metadata";
  // Save the position as playback advances, and forget it when the file ends so
  // a finished film restarts next time rather than resuming to its last frame.
  video.addEventListener("timeupdate", () => saveCurrentPosition(video));
  video.addEventListener("ended", () => {
    if (resumeIdentity) clearResumePosition(resumeIdentity.infoHash, resumeIdentity.filename);
  });
  return video;
}

/**
 * Attach subtitle tracks to a `<video>`.
 *
 * `label` comes from a filename, i.e. from whoever made the torrent, so it is
 * set as a property and never as markup — the same rule as everything else in
 * this file.
 *
 * A `<track>` that fails to load — the sibling `.vtt` route 502s, or the
 * session was reaped — otherwise just stays in the menu and shows nothing
 * when picked, which is the same silent-freeze shape as the mid-playback
 * stall this file already has an answer for. `error` is bound per element and
 * routed through a fresh `createTrackFailureTracker()` (one per mount, so a
 * page navigation starts clean); the tracker decides WHETHER a given failure
 * is worth a notice and WHAT it says, and this function only asks it and
 * forwards a non-null answer to `showNotice`.
 */
function addTracks(video: HTMLVideoElement, specs: TrackSpec[]): void {
  const tracker = createTrackFailureTracker();
  for (const spec of specs) {
    const track = document.createElement("track");
    track.kind = "subtitles";
    track.src = spec.src;
    track.srclang = spec.srclang;
    track.label = spec.label;
    track.default = spec.default;
    track.addEventListener("error", () => {
      const message = tracker.report(spec);
      if (message !== null) showNotice(message, { persist: true });
    });
    video.append(track);
  }
}

/**
 * Watch a `<video>` for the failure that produces no event.
 *
 * Shared by every rung that mounts an element, because an HLS mount needs
 * exactly the same "no frame, no error, twelve seconds" detection as a direct
 * `src` does — and two copies of it would drift.
 *
 * The silent failure is the one that matters. A container the browser hates
 * often produces no `error` event at all: the element simply never reaches
 * `loadeddata`. So the timer is the primary detector and the event is the fast
 * path, and the first of them to fire wins.
 */
function watch(video: HTMLVideoElement, target: PlayerTarget): { report: (r: FallbackReason) => void } {
  // THREE states, not one flag. Collapsing them into a single `settled` latch is
  // the bug this shape replaces: the latch was set by the first `playing` event
  // and then swallowed every subsequent failure, so a stream that died partway
  // through left a frozen <video> and told the user nothing at all.
  //
  // - `started`: a frame arrived, so the start-up stall timer is wrong now.
  // - `replaced`: a card has taken the element's place; there is nothing to
  //   annotate and nothing to fail a second time.
  // - `notified`: a mid-playback failure is already on screen, so a burst of
  //   error events produces one notice rather than a flicker of them.
  let started = false;
  let replaced = false;
  let notified = false;

  const fail = (reason: FallbackReason): void => {
    if (replaced) return;
    replaced = true;
    clearTimeout(timer);
    clearTimeout(stallTimer);
    // Removing the src and calling load() is what actually stops an in-flight
    // fetch; dropping the element alone leaves the request running in some
    // browsers, and behind it a range request against a live torrent.
    video.removeAttribute("src");
    video.load();
    showFallback(reason, target.filename);
  };

  /**
   * Report one failure, to whichever half of the player's life it belongs to.
   *
   * `routeFailure` makes the choice and is unit-tested; this is the wiring for
   * its two answers. The notice branch deliberately leaves the element alone:
   * the user has already watched some of this, and destroying it would throw
   * away their position to tell them something untrue about what they saw.
   */
  const report = (reason: FallbackReason): void => {
    if (routeFailure(started) === "card") {
      fail(reason);
      return;
    }
    if (replaced || notified) return;
    notified = true;
    showNotice(interruptedNotice(reason), { persist: true });
  };

  const ok = (): void => {
    if (replaced) return;
    started = true;
    clearTimeout(timer);
  };

  // The start-up watchdog: no frame at all, ever. Disarmed by `ok`.
  const timer = setTimeout(() => report("stall"), STALL_MS);

  // The other watchdog, and the one this file previously had no answer for: a
  // player that ran and then stopped advancing. `waiting` is the browser saying
  // it has run out of buffered media, which is exactly the shape of a provider
  // transcode that stops producing segments — and on that path hls.js may report
  // nothing fatal, so without this timer there is no event to react to at all.
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const armStall = (): void => {
    if (replaced || !started) return;
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => report("stall"), PLAYBACK_STALL_MS);
  };
  // Progress is the all-clear. If a gap filled itself after we spoke, the notice
  // is now false, so it goes — and `notified` resets, because the next stall is
  // news again.
  const progressing = (): void => {
    clearTimeout(stallTimer);
    stallTimer = undefined;
    if (notified) {
      notified = false;
      hideNotice();
    }
  };

  video.addEventListener("error", () => report("error"));
  video.addEventListener("loadeddata", ok);
  video.addEventListener("playing", ok);
  video.addEventListener("waiting", armStall);
  video.addEventListener("stalled", armStall);
  video.addEventListener("timeupdate", progressing);
  video.addEventListener("playing", progressing);
  // A file that reaches its end has not stalled, and must not be accused of it.
  video.addEventListener("ended", () => {
    clearTimeout(stallTimer);
    stallTimer = undefined;
  });
  return { report };
}

// autoplay is blocked without a user gesture in every browser that matters; the
// rejection is expected and is not a playback failure, so it must never reach
// `fail`. The controls are right there.
function tryPlay(video: HTMLVideoElement): void {
  void video.play().catch(() => {});
}

function mountVideo(target: PlayerTarget, src: string, tracks: TrackSpec[]): void {
  const video = createVideo();
  video.src = src;
  watch(video, target);
  addTracks(video, tracks);
  stage.replaceChildren(video);
  tryPlay(video);
}

// ---- casting ----------------------------------------------------------------
//
// Wiring only. Every decision — the label, the disabled reason, the status line,
// which controls to offer, which subtitle to send — is in `castModel.ts`, which
// has tests. Nothing below chooses anything.

const castBox = el<HTMLDivElement>("cast");

/**
 * What the cast UI is drawn from. All three start null, which `castButtonView`
 * reports as "hidden" — so nothing appears until the server has answered.
 */
let castDevices: CastDevicesResponse | null = null;
let castStatus: CastStatusResponse | null = null;
let castInfo: StreamInfoResponse | null = null;
let castTarget: PlayerTarget | null = null;
/** The <video> element on screen, so a cast can pause it and a stop can resume. */
let castVideo: HTMLVideoElement | null = null;
/** True while the device list is expanded, so a re-render does not collapse it. */
let castPickerOpen = false;

function castHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", ...authHeadersFor(readStoredToken()) };
}

/**
 * Ask the server what can be cast to.
 *
 * Null on any failure, including the 401 a cold-opened player link gets: this
 * page authenticates media with the session capability in `?k=`, but `/api/cast/*`
 * needs the bearer token, which only a tab that came from the dashboard has. Null
 * means the button stays hidden, which is the honest answer — someone else's link
 * cannot drive the devices in this house.
 */
async function fetchCastDevices(): Promise<CastDevicesResponse | null> {
  try {
    const res = await fetch("/api/cast/devices", { headers: castHeaders() });
    if (!res.ok) return null;
    return (await res.json()) as CastDevicesResponse;
  } catch {
    return null;
  }
}

async function castCommand(action: CastControl): Promise<void> {
  try {
    const res = await fetch("/api/cast/command", {
      method: "POST",
      headers: castHeaders(),
      body: JSON.stringify({ action }),
    });
    const body = (await res.json()) as CastStatusResponse & { error?: string };
    if (!res.ok) {
      showNotice(body.error ?? "That did not work.");
      return;
    }
    castStatus = body;
    renderCast();
  } catch {
    showNotice("Could not reach torlnk.");
  }
}

async function startCast(deviceId: string): Promise<void> {
  if (!castTarget) return;
  castPickerOpen = false;
  const subtitleIndex = castSubtitleIndex(castInfo);
  try {
    const res = await fetch("/api/cast/start", {
      method: "POST",
      headers: castHeaders(),
      body: JSON.stringify({
        deviceId,
        sid: castTarget.sid,
        index: castTarget.index,
        ...(subtitleIndex === undefined ? {} : { subtitleIndex }),
      }),
    });
    const body = (await res.json()) as CastStatusResponse & { error?: string };
    if (!res.ok) {
      // The server's message is already fit for the screen — a CastError's is
      // written to be read by a person. Persisted, because it explains a
      // television that is going to stay blank.
      showNotice(body.error ?? "Could not cast that.", { persist: true });
      renderCast();
      return;
    }
    castStatus = body;
    renderCast();
  } catch {
    showNotice("Could not reach torlnk.");
  }
}

function renderCast(): void {
  const view = castButtonView({
    devices: castDevices,
    status: castStatus,
    castBlockers: castInfo?.castBlockers ?? [],
    hasHls: castInfo?.hls != null,
  });
  const children: HTMLElement[] = [];

  if (view.state === "casting" && castStatus) {
    // The local element stops: two copies of the same film, half a minute apart,
    // is the worst thing this feature could do.
    castVideo?.pause();
    const label = document.createElement("p");
    label.className = "cast-label";
    label.textContent = view.label;
    children.push(label);
    const line = castStatusLine(castStatus);
    if (line) {
      const status = document.createElement("p");
      status.className = "cast-status";
      status.textContent = line;
      children.push(status);
    }
    for (const control of castControls(castStatus)) {
      children.push(
        button(control === "stop" ? "Stop casting" : control === "play" ? "Resume" : "Pause", () => {
          void castCommand(control);
        }),
      );
    }
  } else if (view.state === "ready") {
    const devices = castDevices?.devices ?? [];
    if (castPickerOpen && devices.length > 1) {
      for (const device of devices) {
        // textContent, never markup: a device name is whatever someone typed
        // into the Google Home app.
        children.push(
          button(device.model ? `${device.name} · ${device.model}` : device.name, () => {
            void startCast(device.id);
          }),
        );
      }
      children.push(
        button("Cancel", () => {
          castPickerOpen = false;
          renderCast();
        }),
      );
    } else {
      children.push(
        button(view.label, () => {
          // One device casts straight away; several open the list. A picker for a
          // single television is a click that asks a question with one answer.
          if (devices.length === 1) void startCast(devices[0]!.id);
          else {
            castPickerOpen = true;
            renderCast();
          }
        }),
      );
    }
  } else if (view.state === "disabled" || view.state === "finding") {
    const b = button(view.label, () => {});
    b.disabled = true;
    children.push(b);
    if (view.disabledReason !== null) {
      // A paragraph, not a `title` attribute: a phone can never show a tooltip,
      // and this is the whole explanation.
      const why = document.createElement("p");
      why.className = "cast-why";
      why.textContent = view.disabledReason;
      children.push(why);
    }
  }

  castBox.replaceChildren(...children);
  // The local player comes back when a cast ends, wherever it ended — the Stop
  // button here, the TV's own remote, or a dropped connection.
  if (view.state !== "casting") castVideo?.play().catch(() => {});
}

/**
 * Follow cast state for as long as this page is open.
 *
 * The same `/api/events` stream the dashboard uses, so a cast started on a laptop
 * shows on a phone looking at this server. The token rides in `?k=` because
 * `EventSource` cannot set a header; with no token there is nothing to follow,
 * and the button is hidden anyway.
 */
function followCast(): void {
  const token = readStoredToken();
  if (!token) return;
  const source = new EventSource(`/api/events?k=${encodeURIComponent(token)}`);
  source.addEventListener("cast", (event) => {
    try {
      const body = JSON.parse((event as MessageEvent<string>).data) as CastStatusResponse;
      castStatus = body;
      // A cast that ended badly says so once, and persists: it explains a
      // television that has stopped, which a four-second notice would not.
      if (body.notice) showNotice(body.notice, { persist: true });
      renderCast();
    } catch {
      // A frame this page cannot parse is not worth interrupting playback for.
    }
  });
}

async function render(): Promise<void> {
  const target = parsePlayerLocation(location.pathname, location.search);
  if (!target || !target.capability) {
    nameLabel.textContent = "";
    showFallback("no-link", "");
    return;
  }

  castTarget = target;
  // Not awaited: discovery listens on a multicast socket for two seconds, and a
  // player page must not wait on the network to show a film. The button appears
  // when it answers (`castButtonView` reports "hidden" until then).
  void fetchCastDevices().then((devices) => {
    castDevices = devices;
    renderCast();
  });
  // Likewise not awaited: the subtitle search button depends on it, but the
  // page must not wait on it to show a film. A failure leaves the flag false,
  // which hides the button — the right degradation.
  void fetchSubtitlesConfigured();

  nameLabel.textContent = target.filename || "Unnamed file";
  nameLabel.title = target.filename;
  document.title = target.filename ? `${target.filename} — torlnk` : "torlnk";

  // From the URL, before any fetch — so there is a way back even if every
  // request below fails. Upgraded to the session's release name if `.files`
  // lands. Skipped for an unnamed link, where there is nothing to parse.
  if (target.filename) renderBreadcrumb(target.filename);

  const stream = absoluteUrl(location.origin, streamPath(target));
  const playlist = absoluteUrl(location.origin, playlistPath(target));

  const platform = detectPlatform(navigator.userAgent);
  const m3u = linkButton("Download .m3u", playlist);
  const vlc = vlcLinks(stream, platform).map((link) => linkButton(link.label, link.href));

  // Ordered by what actually works here, not by a fixed list. `primaryAction`
  // carries the reasoning; the effect is that a phone leads with Open in VLC
  // rather than with a download its OS will not hand to a player, and the lead
  // control is the only highlighted one so there is a first thing to press.
  const lead = primaryAction(platform) === "vlc" && vlc.length > 0 ? vlc : [m3u];
  const rest = lead === vlc ? [m3u] : vlc;
  lead[0]?.classList.add("primary");

  const controls: (HTMLButtonElement | HTMLAnchorElement)[] = [
    ...lead,
    button("Copy stream URL", () => {
      // copyText must be called straight from the click with nothing awaited in
      // front of it: on an insecure origin — the normal way this dashboard is
      // reached over a LAN — it copies via execCommand, which the browser only
      // permits inside the task the gesture started.
      const outcome = copyText(stream, clipboardPorts());
      void Promise.resolve(outcome).then((result) => {
        // Persisted for "manual" alone: that notice is an instruction attached
        // to a field that stays on screen, so letting it self-clear would leave
        // an unlabelled selected URL box and no reason for it.
        showNotice(copyNotice(result), { persist: result === "manual" });
        if (result === "manual") revealManualCopy(stream);
        else clearManualCopy();
      });
    }),
    ...rest,
  ];
  // The vlcLinks append that used to sit here is gone, not lost: `lead` and
  // `rest` above already place those buttons, and by platform rather than
  // always last. Appending them again would render VLC twice.
  //
  // replaceChildren drops any field left over from the previous target, so the
  // reference has to go with it.
  manualField = null;
  actions.replaceChildren(...controls);

  // The rest of the torrent, and the bookkeeping — BEFORE the playability
  // question below, and never gated on its answer. The whole reported failure
  // is the flow where the browser CANNOT play the file: the user downloads the
  // .m3u, watches it in VLC, comes back, and wants the next episode. Putting
  // this after an early `return` would remove it from exactly that case.
  //
  // Not awaited: `.files` is a small JSON read and the playability probe behind
  // `.info` can take seconds, so they run together and whichever lands first
  // paints. Nothing below depends on this.
  void fetchFiles(target).then((body) => {
    if (!body) return; // offline, a 401, an older server — the page still plays
    recordPlayed(body, target);
    renderEpisodes(body, target);
    // The file's stable identity, for resume, and the release name, for subtitle
    // search. Both come from .files, which lands in parallel with .info; setting
    // them here is what lets maybeApplyResume and maybeOfferSubtitleSearch act
    // once .info has also answered.
    const filename = body.files.find((f) => f.index === target.index)?.filename;
    if (filename) {
      resumeIdentity = { infoHash: body.infoHash, filename };
      subtitleReleaseName = subtitleReleaseNameFor(body.name, filename);
      maybeApplyResume();
      maybeOfferSubtitleSearch();
    }
  });

  // Ask the server what this file actually is before creating any element. This
  // is what removes the twelve-second black rectangle: a container or codec the
  // browser refuses is now known up front rather than discovered by a decode
  // error that, for mkv in Chrome, never even fires.
  const info = await fetchInfo(target);
  castInfo = info;
  renderCast();
  const tracks = subtitleTracks(info, target);
  const download = subtitleDownload(info, target);
  if (download) {
    actions.appendChild(linkButton(download.label, download.href));
  }
  // A file with no renderable subtitles of its own can still be searched for
  // some. The decision needs .info (does it have subs?), .files (the release
  // name), and the configured flag — all three are known by now, or will be
  // shortly. If .files has not landed yet, subtitleReleaseName is "" and the
  // offer is skipped; the button simply does not appear, which is the honest
  // answer for a page that cannot yet name the release.
  const hasRenderableSubs = (info?.subtitles.files ?? []).some((f) => f.renderable);
  subtitleHasRenderable = hasRenderableSubs;
  const chosen = chooseSource(info, target.filename);
  // Only a file that will play here has a video to attach a subtitle to; on the
  // "needs a real player" card the button would search, download, and show nothing.
  subtitleStageReady = chosen.rung !== "card";
  maybeOfferSubtitleSearch();
  if (chosen.rung === "card") {
    showFallback(chosen.reason ?? "container", target.filename, info?.facts, info);
    return;
  }
  if (chosen.rung === "provider-hls" && info?.hls) {
    const video = createVideo();
    const settle = watch(video, target);
    addTracks(video, tracks);
    stage.replaceChildren(video);
    // The manifest is on the provider's own host, so no capability is appended:
    // it is already a capability, being an unguessable URL minted for this file.
    await mountHls(video, info.hls, { onError: () => settle.report("error") });
    tryPlay(video);
    maybeApplyResume();
    return;
  }
  mountVideo(target, stream, tracks);
  maybeApplyResume();
}

/**
 * Fetch `.info`, or null.
 *
 * Null on any failure — offline, a 401, a server old enough not to have the
 * route. `chooseSource` treats null as "decide from the filename", which is
 * what this page did before the route existed, so a failure here degrades to
 * the previous behaviour rather than to a blank page.
 */
async function fetchInfo(target: PlayerTarget): Promise<StreamInfoResponse | null> {
  try {
    const res = await fetch(absoluteUrl(location.origin, infoPath(target)));
    if (!res.ok) return null;
    return (await res.json()) as StreamInfoResponse;
  } catch {
    return null;
  }
}

/** Fetch `.files`, or null. Null on any failure, for the reason `fetchInfo` is. */
async function fetchFiles(target: PlayerTarget): Promise<StreamFilesResponse | null> {
  try {
    const res = await fetch(absoluteUrl(location.origin, filesPath(target)));
    if (!res.ok) return null;
    return (await res.json()) as StreamFilesResponse;
  } catch {
    return null;
  }
}

/**
 * Tell the server this file was opened, so Continue-watching keeps advancing.
 *
 * THE SAME CALL THE PICKER MAKES, deliberately. `app.ts` fires this before
 * navigating here, which was the only writer while the picker was the only way
 * to reach a player page. Jumping episode to episode from the list below never
 * touches the picker, so without this the high-water mark would freeze at
 * whichever episode you happened to pick — and the saved pane would keep
 * offering an episode you watched an hour ago.
 *
 * One mechanism, two call sites, one route. `recordPlayedFile`
 * (`src/core/streamHistory.ts`) is a high-water mark that returns the same array
 * reference when nothing moved, so recording twice costs nothing and the
 * picker's call stays as the fallback for when this one cannot be made.
 *
 * BEST-EFFORT, and silent. `/api/library` needs the bearer token, which this
 * page reads from sessionStorage: `openPlayer` navigates the same tab, so it is
 * simply there for the ordinary flow. A cold-opened player URL — a bookmark, a
 * link handed to a phone — has no token and does not record, which is the right
 * answer for someone else's link anyway. Nothing here is worth interrupting
 * playback to report.
 */
function recordPlayed(body: StreamFilesResponse, target: PlayerTarget): void {
  const filename = body.files.find((f) => f.index === target.index)?.filename;
  if (!filename) return;
  const request: LibraryRequest = {
    infoHash: body.infoHash,
    name: body.name,
    action: "watched",
    filename,
  };
  void fetch("/api/library", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeadersFor(readStoredToken()) },
    body: JSON.stringify(request),
  }).catch(() => {});
}

/** One heading in the episode list. A `<p>`, not an `<h*>`: it labels a run of rows. */
function listHeading(text: string): HTMLParagraphElement {
  const p = document.createElement("p");
  p.className = "episodes-heading";
  p.textContent = text;
  return p;
}

/** The show/film name over the whole list — "The Boys" atop its own filenames. */
function seriesTitle(text: string): HTMLHeadingElement {
  const h = document.createElement("h2");
  h.className = "episodes-title";
  h.textContent = text;
  return h;
}

/**
 * One row: a link to the same page for a different file.
 *
 * `textContent`, as everywhere on this page — a filename comes out of a torrent,
 * i.e. from whoever uploaded it. The `href` is a property assignment built by
 * `playerPath`, not markup. The badge is a separate `<span>` (rather than part
 * of the same text node) purely so CSS can colour it without touching the rest
 * of the line.
 */
function episodeRow(row: EpisodeRow): HTMLAnchorElement {
  const a = document.createElement("a");
  a.className = row.current ? "episode-row is-current" : "episode-row";
  a.href = row.href;
  a.title = row.file.filename;
  if (row.badge) {
    const badge = document.createElement("span");
    badge.className = "episode-badge";
    badge.textContent = row.badge;
    a.append(badge);
  }
  a.append(document.createTextNode(row.text));
  if (row.current) {
    // The page you are already on. Announced rather than merely styled, so the
    // list reads the same to a screen reader as it looks.
    a.setAttribute("aria-current", "true");
  }
  return a;
}

/**
 * The rest of the torrent, under the player.
 *
 * Hidden entirely for a single-file session, so a film looks exactly as it did
 * before this existed.
 */
/**
 * The way back to the show.
 *
 * Rendered from whatever name is available, and rendered EARLY. The first call
 * uses `?n=`, the filename in the page's own URL, so the breadcrumb is on screen
 * before any request has been made — and, crucially, still on screen when
 * `.files` fails. That is the case where it matters most: a session the registry
 * has reaped leaves a page that can neither play nor list anything, and the
 * breadcrumb is then the only way out that does not involve the address bar. An
 * earlier version rendered it inside `renderEpisodes`, which meant it vanished
 * in exactly that situation.
 *
 * The second call, once `.files` lands, upgrades it to the session's release
 * name — "Harrowgate.S03.1080p.WEB-DL" names the show more reliably than one
 * episode's filename does, and for a file inside a folder it may be the only
 * thing that names it at all.
 */
function renderBreadcrumb(name: string): void {
  const crumb = breadcrumbFor(name);
  breadcrumb.replaceChildren(link(crumb.label, crumb.href));
  breadcrumb.hidden = false;
}

function renderEpisodes(body: StreamFilesResponse, target: PlayerTarget): void {
  const view = upNextView(body, target.sid, target.index, target.capability);

  renderBreadcrumb(body.name);

  if (view.rows.length === 0) {
    episodes.replaceChildren();
    episodes.hidden = true;
    return;
  }

  const nodes: HTMLElement[] = [];
  // The show/film's own name, so the list reads as "The Boys, episode by
  // episode" rather than sixty near-identical filenames with no header.
  if (view.title) nodes.push(seriesTitle(view.title));
  // "Up next" sits ABOVE the full list on purpose: it is the one action this
  // page exists to offer, and it must not depend on scrolling past sixty rows.
  if (view.next) nodes.push(listHeading("up next"), episodeRow(view.next));
  // Appended rather than built with the other controls because it depends on
  // `.files`, which lands after the first paint. WHETHER to show it and WHAT to
  // call it are `upNextView`'s answers, not this file's — it used to hang off
  // "is there a next row", which offered "rest of season" from a bonus feature.
  if (view.restLabel !== null) {
    actions.append(
      linkButton(view.restLabel, absoluteUrl(location.origin, restPlaylistPath(target))),
    );
  }
  nodes.push(listHeading(view.next ? "all episodes" : "everything in this torrent"));
  for (const row of view.rows) {
    if (row.heading) nodes.push(listHeading(row.heading));
    nodes.push(episodeRow(row));
  }
  episodes.replaceChildren(...nodes);
  episodes.hidden = false;
}

/** A plain anchor. Same rule as everything else here: textContent, href as a property. */
function link(text: string, href: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.textContent = text;
  a.href = href;
  return a;
}

/**
 * Back means "the page I came from", when this tab knows where that was.
 *
 * `backTarget` (returnTo.ts) decides; this is the two DOM effects of its two
 * answers. Note what it is NOT keyed on: `document.referrer` is always empty
 * here, because `player.html` sets `no-referrer` so this page's `?k=` never
 * leaks into a Referer — a back link built on the referrer would silently never
 * fire, which is exactly what happened on the first attempt.
 *
 * The href is also rewritten up front rather than only on click, so that
 * middle-click, "open in new tab" and the status bar all agree with what a
 * plain click does.
 */
const back = backTarget(readReturn(), history.length, backLink.getAttribute("href") ?? "/");
if (back.kind === "href") {
  backLink.href = back.href;
} else {
  backLink.addEventListener("click", (event) => {
    event.preventDefault();
    history.back();
  });
}

followCast();
void render();
