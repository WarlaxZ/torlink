import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { SubtitlePrompt, type SubtitlePromptView, type SubtitleRow } from "./SubtitlePrompt";

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

const ROWS: SubtitleRow[] = [
  { id: "https://subs5.strem.io/a/file/1", label: "English", filename: "Kestrel.2010.BluRay.srt", preferred: true },
  { id: "https://subs5.strem.io/a/file/2", label: "French", filename: "Kestrel.2010.fr.srt", preferred: false },
];

function setup(view: SubtitlePromptView) {
  const onPick = vi.fn();
  const onCancel = vi.fn();
  const r = render(<SubtitlePrompt width={80} title="Kestrel" view={view} onPick={onPick} onCancel={onCancel} />);
  return { ...r, onPick, onCancel };
}

describe("SubtitlePrompt", () => {
  it("lists each subtitle with its language and release name", () => {
    const { lastFrame } = setup({ kind: "results", rows: ROWS });
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Subtitles for Kestrel");
    expect(frame).toContain("English");
    expect(frame).toContain("Kestrel.2010.BluRay.srt");
    expect(frame).toContain("French");
  });

  it("downloads the highlighted row on enter, and the next one after moving down", async () => {
    const first = setup({ kind: "results", rows: ROWS });
    first.stdin.write("\r");
    await flush();
    expect(first.onPick).toHaveBeenCalledWith(ROWS[0]);

    const second = setup({ kind: "results", rows: ROWS });
    second.stdin.write("\u001B[B");
    await flush();
    second.stdin.write("\r");
    await flush();
    expect(second.onPick).toHaveBeenCalledWith(ROWS[1]);
  });

  it("shows a window of the list, keeping the cursor row and the key hints on screen", async () => {
    const many: SubtitleRow[] = Array.from({ length: 30 }, (_, i) => ({
      id: `id${i}`,
      label: `Lang${i}`,
      filename: `f${i}.srt`,
      preferred: false,
    }));
    const { lastFrame, stdin } = setup({ kind: "results", rows: many });
    expect(lastFrame()).toContain("Lang0");
    expect(lastFrame()).not.toContain("Lang29");
    expect(lastFrame()).toContain("1 of 30");
    expect(lastFrame()).toContain("esc cancel");
    for (let i = 0; i < 20; i++) {
      stdin.write("\u001B[B");
      await flush();
    }
    expect(lastFrame()).toContain("Lang20");
    expect(lastFrame()).not.toContain("Lang0 ");
    expect(lastFrame()).toContain("21 of 30");
  });

  it("cancels on escape", async () => {
    const { stdin, onCancel } = setup({ kind: "results", rows: ROWS });
    stdin.write("\u001B");
    await flush();
    await flush();
    expect(onCancel).toHaveBeenCalled();
  });

  it("says what is happening in the loading, empty and error views, and never picks", async () => {
    for (const [view, text] of [
      [{ kind: "loading" }, "Searching for subtitles"],
      [{ kind: "empty" }, "No subtitles found"],
      [{ kind: "error", message: "Couldn't reach the subtitle service" }, "Couldn't reach the subtitle service"],
    ] as const) {
      const { lastFrame, stdin, onPick } = setup(view);
      expect(lastFrame()).toContain(text);
      stdin.write("\r");
      await flush();
      expect(onPick).not.toHaveBeenCalled();
    }
  });
});
