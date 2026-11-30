import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { Panel } from "./Panel";
import { windowStart, wrapStep } from "../move";

/** Rows shown at once: the list scrolls so the panel and its hints always fit. */
const VISIBLE_ROWS = 8;
import { COLOR, ICON } from "../theme";

/** One subtitle a search returned, as the prompt draws it. */
export interface SubtitleRow {
  id: string;
  label: string;
  filename: string;
  preferred: boolean;
}

export type SubtitlePromptView =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "empty" }
  | { kind: "results"; rows: SubtitleRow[] };

export interface SubtitlePromptProps {
  width: number;
  /** The title being searched for, shown in the panel header. */
  title: string;
  view: SubtitlePromptView;
  /** Download the highlighted subtitle. Only called in the results view. */
  onPick: (row: SubtitleRow) => void;
  onCancel: () => void;
}

/**
 * The subtitle search prompt: a list of OpenSubtitles hits for a title, with
 * the English one marked and floated to the top. `↵` downloads the highlighted
 * one to the download folder; `esc` cancels.
 *
 * The view is a prop rather than internal state because the search is async —
 * App.tsx owns the fetch and hands the result back as one of the four shapes.
 * This component is pure rendering plus cursor movement, which keeps it testable
 * the way every other prompt here is.
 */
export function SubtitlePrompt({ width, title, view, onPick, onCancel }: SubtitlePromptProps) {
  const [cursor, setCursor] = useState(0);
  const rows = view.kind === "results" ? view.rows : [];
  const clamped = Math.min(cursor, Math.max(0, rows.length - 1));
  const start = windowStart(clamped, rows.length, VISIBLE_ROWS);

  useInput(
    (input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }
      if (view.kind !== "results" || rows.length === 0) return;
      if (key.upArrow) setCursor(wrapStep(clamped, -1, rows.length));
      else if (key.downArrow) setCursor(wrapStep(clamped, 1, rows.length));
      else if (key.return) {
        const row = rows[clamped];
        if (row) onPick(row);
      }
    },
    { isActive: true },
  );

  return (
    <Box flexDirection="column" width={width}>
      <Panel title={`subtitles for ${title}`} width={width} focused>
        {view.kind === "loading" && <Text dimColor>Searching for subtitles…</Text>}
        {view.kind === "error" && <Text color={COLOR.bad}>{view.message}</Text>}
        {view.kind === "empty" && <Text dimColor>No subtitles found.</Text>}
        {view.kind === "results" &&
          rows.slice(start, start + VISIBLE_ROWS).map((row, k) => {
            const i = start + k;
            const selected = i === clamped;
            return (
              <Box key={row.id}>
                <Text color={selected ? COLOR.accent : undefined}>
                  {selected ? `${ICON.pointer} ` : "  "}
                </Text>
                {row.preferred && <Text color={COLOR.accent}>★ </Text>}
                <Text dimColor={!selected}>{row.label}</Text>
                <Text dimColor>{`  ${row.filename}`}</Text>
              </Box>
            );
          })}
        {view.kind === "results" && rows.length > VISIBLE_ROWS && (
          <Text dimColor>{`  ${clamped + 1} of ${rows.length}`}</Text>
        )}
      </Panel>
      <Box marginTop={1}>
        {view.kind === "results" ? (
          <>
            <Text color={COLOR.alt}>↑↓</Text>
            <Text dimColor> move</Text>
            <Text dimColor>{`     ${ICON.dot}     `}</Text>
            <Text color={COLOR.alt}>↵</Text>
            <Text dimColor> download to your folder</Text>
          </>
        ) : null}
        <Text dimColor>{`     ${ICON.dot}     `}</Text>
        <Text color={COLOR.alt}>esc</Text>
        <Text dimColor> cancel</Text>
      </Box>
    </Box>
  );
}
