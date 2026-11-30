import { describe, expect, it } from "vitest";
import { safeSubtitleBase } from "./subtitleName";

describe("safeSubtitleBase", () => {
  it("strips the subtitle extension", () => {
    expect(safeSubtitleBase("Kestrel.2010.1080p.BluRay.srt", "English")).toBe("Kestrel.2010.1080p.BluRay");
  });

  it("keeps only the last path segment, so a name cannot climb out of the folder", () => {
    expect(safeSubtitleBase("../../../.bashrc.srt", "English")).toBe("bashrc");
    expect(safeSubtitleBase("..\\..\\evil\\Ashfall.srt", "English")).toBe("Ashfall");
    expect(safeSubtitleBase("/etc/passwd", "English")).toBe("passwd");
  });

  it("drops control characters and reserved characters", () => {
    expect(safeSubtitleBase("a\u0000b\nc:d?.srt", "English")).toBe("abcd");
  });

  it("falls back to the label when nothing usable is left, and never returns a bare path", () => {
    expect(safeSubtitleBase("", "English")).toBe("English");
    expect(safeSubtitleBase("../", "English")).toBe("English");
    expect(safeSubtitleBase("..", "../x")).toBe("x");
    expect(safeSubtitleBase("", "///")).toBe("subtitle");
  });

  it("caps very long names", () => {
    expect(safeSubtitleBase("x".repeat(500) + ".srt", "English").length).toBeLessThanOrEqual(120);
  });
});
