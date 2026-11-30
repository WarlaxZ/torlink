import { afterEach, describe, expect, it } from "vitest";
import {
  clearResumePosition,
  loadResumePosition,
  resumeKey,
  saveResumePosition,
  shouldResume,
} from "./resumePosition";

// The module reads and writes `localStorage` directly. The tests run in a Node
// environment with no DOM, so a minimal in-memory stand-in is installed for the
// duration of the suite. It is deliberately just enough surface — getItem,
// setItem, removeItem — to exercise the store without pretending to be the real
// thing.
function installLocalStorage(): void {
  const backing = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    setItem: (k: string, v: string) => {
      backing.set(k, String(v));
    },
    removeItem: (k: string) => {
      backing.delete(k);
    },
    clear: () => backing.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
}

afterEach(() => {
  // Each test starts from an empty store; the key is fixed so a leftover value
  // from a previous test cannot leak into the next.
  try {
    localStorage.removeItem("torlnk.resume");
  } catch {
    /* no storage installed */
  }
});

const NOW = 1_700_000_000_000;

describe("resumeKey", () => {
  it("joins the infoHash and filename with a colon", () => {
    expect(resumeKey("abc123", "Kepler.S02E04.mkv")).toBe("abc123:Kepler.S02E04.mkv");
  });

  it("is empty when either half is missing", () => {
    expect(resumeKey("", "Kepler.S02E04.mkv")).toBe("");
    expect(resumeKey("abc123", "")).toBe("");
    expect(resumeKey("", "")).toBe("");
  });
});

describe("shouldResume", () => {
  it("resumes to a mid-file position", () => {
    expect(shouldResume({ time: 300, duration: 6000, savedAt: NOW }, NOW)).toBe(300);
  });

  it("returns null for no entry", () => {
    expect(shouldResume(undefined, NOW)).toBeNull();
  });

  it("drops a stale position past the TTL", () => {
    const thirtyOneDaysAgo = NOW - 31 * 24 * 60 * 60 * 1000;
    expect(shouldResume({ time: 300, duration: 6000, savedAt: thirtyOneDaysAgo }, NOW)).toBeNull();
  });

  it("keeps a position just inside the TTL", () => {
    const twentyNineDaysAgo = NOW - 29 * 24 * 60 * 60 * 1000;
    expect(shouldResume({ time: 300, duration: 6000, savedAt: twentyNineDaysAgo }, NOW)).toBe(300);
  });

  it("treats a position at the finished line as watched", () => {
    // 95% of 6000s is 5700s. At or past it, the file restarts.
    expect(shouldResume({ time: 5700, duration: 6000, savedAt: NOW }, NOW)).toBeNull();
    expect(shouldResume({ time: 5900, duration: 6000, savedAt: NOW }, NOW)).toBeNull();
  });

  it("resumes just before the finished line", () => {
    expect(shouldResume({ time: 5699, duration: 6000, savedAt: NOW }, NOW)).toBe(5699);
  });

  it("ignores a position under three seconds", () => {
    expect(shouldResume({ time: 2, duration: 6000, savedAt: NOW }, NOW)).toBeNull();
    expect(shouldResume({ time: 0, duration: 6000, savedAt: NOW }, NOW)).toBeNull();
  });

  it("resumes a position of exactly three seconds", () => {
    expect(shouldResume({ time: 3, duration: 6000, savedAt: NOW }, NOW)).toBe(3);
  });

  it("treats a position past the end as watched", () => {
    // A position saved after the duration was known can exceed it (a seek, a
    // re-encode). Past the finished line it means the file was watched, so it
    // restarts rather than resuming to its last frame.
    expect(shouldResume({ time: 7000, duration: 6000, savedAt: NOW }, NOW)).toBeNull();
  });

  it("handles a missing duration by clamping only the lower bound", () => {
    expect(shouldResume({ time: 300, duration: 0, savedAt: NOW }, NOW)).toBe(300);
    // A negative time is "barely started" — under three seconds — so it does
    // not resume rather than clamping to zero.
    expect(shouldResume({ time: -5, duration: 0, savedAt: NOW }, NOW)).toBeNull();
  });
});

describe("saveResumePosition / loadResumePosition", () => {
  it("round-trips a position", () => {
    installLocalStorage();
    saveResumePosition("abc", "film.mkv", 120, 6000, NOW);
    expect(loadResumePosition("abc", "film.mkv", NOW)).toBe(120);
  });

  it("does not resume a different file", () => {
    installLocalStorage();
    saveResumePosition("abc", "film.mkv", 120, 6000, NOW);
    expect(loadResumePosition("abc", "other.mkv", NOW)).toBeNull();
    expect(loadResumePosition("xyz", "film.mkv", NOW)).toBeNull();
  });

  it("overwrites an existing position for the same file", () => {
    installLocalStorage();
    saveResumePosition("abc", "film.mkv", 120, 6000, NOW);
    saveResumePosition("abc", "film.mkv", 300, 6000, NOW + 1000);
    expect(loadResumePosition("abc", "film.mkv", NOW + 1000)).toBe(300);
  });

  it("ignores a save with no key", () => {
    installLocalStorage();
    saveResumePosition("", "film.mkv", 120, 6000, NOW);
    expect(loadResumePosition("", "film.mkv", NOW)).toBeNull();
  });
});

describe("clearResumePosition", () => {
  it("removes a remembered position", () => {
    installLocalStorage();
    saveResumePosition("abc", "film.mkv", 120, 6000, NOW);
    clearResumePosition("abc", "film.mkv");
    expect(loadResumePosition("abc", "film.mkv", NOW)).toBeNull();
  });

  it("is a no-op for a file with no position", () => {
    installLocalStorage();
    expect(() => clearResumePosition("abc", "film.mkv")).not.toThrow();
  });
});

describe("a corrupt store", () => {
  it("treats an unreadable value as empty rather than throwing", () => {
    installLocalStorage();
    localStorage.setItem("torlnk.resume", "{not json");
    expect(loadResumePosition("abc", "film.mkv", NOW)).toBeNull();
  });

  it("treats a non-object value as empty", () => {
    installLocalStorage();
    localStorage.setItem("torlnk.resume", "42");
    expect(loadResumePosition("abc", "film.mkv", NOW)).toBeNull();
  });
});
