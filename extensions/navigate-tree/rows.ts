/** The extension's rows in pi's terminal. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  buildRewindOutcomeRow,
  buildSummaryRequestRow,
  REWIND_CUSTOM_TYPE,
  REWIND_OUTCOME_CUSTOM_TYPE,
  type RewindOutcomeData,
  SUMMARY_REQUEST_CUSTOM_TYPE,
} from "./core.ts";
import { extractTextContent } from "./helpers.ts";
import { IDLE_REWIND_NOTE_TYPE } from "./idle-rewind.ts";
import { REWIND_CACHE_NOTE_TYPE } from "./rewind-cache.ts";

/**
 * Minimal TUI component (pi-tui's `Component` shape) rendering plain lines,
 * word-wrapped to the width in terminal cells and styled per line. pi-tui
 * throws on any rendered line wider than the terminal, so every line is
 * measured and wrapped with pi-tui's own helpers (pi's extension loader
 * aliases `@earendil-works/pi-tui` to its bundled copy at runtime).
 */
class StyledLines {
  private readonly lines: string[];
  private readonly style: (line: string) => string;
  private readonly padX: number;

  constructor(lines: string[], style: (line: string) => string, padX = 1) {
    this.lines = lines;
    this.style = style;
    this.padX = padX;
  }

  render(width: number): string[] {
    const inner = Math.max(1, width - 2 * this.padX);
    const pad = " ".repeat(Math.max(0, Math.min(this.padX, width - 1)));
    const out: string[] = [];
    for (const line of this.lines) {
      for (const piece of wrapPlainLine(line, inner)) {
        const row = pad + this.style(piece);
        // Final guard: pi-tui throws on a line wider than the terminal.
        out.push(
          visibleWidth(row) <= width
            ? row
            : truncateToWidth(row, Math.max(0, width), ""),
        );
      }
    }
    return out;
  }

  invalidate(): void {}
}

/**
 * Word-wrap one plain-text line to `width` terminal cells (hard-break words
 * longer than the width). Cells, not code points: `summaryFocus` and error
 * reasons can carry wide characters (CJK, emoji) and tabs. Tabs are
 * expanded first (pi-tui measures one as 3 cells); every piece is then
 * truncated to the width as a final guard (a 2-cell character cannot fit a
 * 1-cell width).
 */
export function wrapPlainLine(line: string, width: number): string[] {
  const w = Math.max(1, Math.floor(width));
  const text = line.replace(/\t/g, "   ");
  if (visibleWidth(text) <= w) return [text];
  return wrapTextWithAnsi(text, w).map((piece) =>
    visibleWidth(piece) <= w ? piece : truncateToWidth(piece, w, ""),
  );
}

/** Register every row. */
export function registerRows(pi: ExtensionAPI): void {
  // TUI rows (#90, O1 / O9). Local components styled through `theme`.
  pi.registerMessageRenderer(
    SUMMARY_REQUEST_CUSTOM_TYPE,
    (message, options, theme) => {
      const d = (message.details ?? {}) as Partial<{
        rewindTo: string;
        newLabel: string;
        contextBefore: number;
        tokensAtTarget: number;
        contextWindow: number;
      }>;
      const row = buildSummaryRequestRow({
        rewindTo: d.rewindTo ?? "?",
        newLabel: d.newLabel ?? "?",
        contextBefore: d.contextBefore ?? 0,
        tokensAtTarget: d.tokensAtTarget ?? 0,
        contextWindow: d.contextWindow ?? 0,
      });
      const lines = [row];
      if (options.expanded) {
        lines.push("", ...extractTextContent(message.content).split("\n"));
      }
      return new StyledLines(
        lines,
        (line) => theme.fg("customMessageText", line),
        options.outputPad ?? 1,
      );
    },
  );
  pi.registerEntryRenderer(
    REWIND_OUTCOME_CUSTOM_TYPE,
    (entry, _options, theme) => {
      const data = entry.data as Partial<RewindOutcomeData> | undefined;
      if (!data || (data.status !== "failed" && data.status !== "aborted")) {
        return undefined;
      }
      return new StyledLines(
        [
          buildRewindOutcomeRow({
            status: data.status,
            reason: String(data.reason ?? ""),
            rewindTo: String(data.rewindTo ?? "?"),
            newLabel: String(data.newLabel ?? "?"),
          }),
        ],
        (line) => theme.fg("error", line),
      );
    },
  );
  // The final error of rewind-driven compaction (#101, D8): one
  // error-styled row, full text, nothing to expand. Every other rewind
  // message (the continuation, the forced-rewind message) keeps pi's
  // default rendering.
  pi.registerMessageRenderer(REWIND_CUSTOM_TYPE, (message, options, theme) => {
    const status = (message.details as { status?: unknown } | undefined)
      ?.status;
    if (status !== "failed") return undefined;
    return new StyledLines(
      extractTextContent(message.content).split("\n"),
      (line) => theme.fg("error", line),
      options.outputPad ?? 1,
    );
  });

  // The post-rewind cache note: one warning-coloured row when displayed.
  pi.registerEntryRenderer(REWIND_CACHE_NOTE_TYPE, (entry, _options, theme) => {
    const data = entry.data as
      | { text?: unknown; display?: unknown }
      | undefined;
    if (data?.display !== true || typeof data.text !== "string") {
      return undefined;
    }
    return new StyledLines([data.text], (line) => theme.fg("warning", line));
  });

  // The idle note: one dim row like pi's own info status (#163), never in
  // context. It reports a planned saving, not a problem.
  pi.registerEntryRenderer(IDLE_REWIND_NOTE_TYPE, (entry, _options, theme) => {
    const data = entry.data as { text?: unknown } | undefined;
    if (typeof data?.text !== "string") return undefined;
    return new StyledLines([data.text], (line) => theme.fg("dim", line));
  });
}
