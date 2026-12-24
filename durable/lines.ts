/**
 * What a person sees of the extension's entries: one quiet line each, with the
 * full text to fold out where there is more. The words are the ones pi's
 * terminal shows (rows.ts). The line is stored in the entry's data, so an app
 * draws it without knowing the kinds.
 */
import {
  buildRewindOutcomeRow,
  buildSummaryRequestRow,
  REWIND_CUSTOM_TYPE,
  REWIND_OUTCOME_CUSTOM_TYPE,
  type RewindOutcomeData,
  SUMMARY_REQUEST_CUSTOM_TYPE,
} from "../extensions/navigate-tree/core.ts";
import { extractTextContent } from "../extensions/navigate-tree/helpers.ts";
import { IDLE_REWIND_NOTE_TYPE } from "../extensions/navigate-tree/idle-rewind.ts";
import { REWIND_CACHE_NOTE_TYPE } from "../extensions/navigate-tree/rewind-cache.ts";

export type LineLevel = "info" | "warning" | "error";

export interface Line {
  readonly text: string;
  readonly level: LineLevel;
  /** Markdown to fold out under the line. */
  readonly more?: string;
}

/** A pi session entry, as far as a line needs it. */
export interface LineSource {
  readonly type: string;
  readonly customType?: string;
  readonly content?: unknown;
  readonly display?: boolean;
  readonly details?: unknown;
  readonly data?: unknown;
  readonly summary?: unknown;
}

/** The mark where the chat went back to an anchor. */
export function rewindLine(
  anchor: string | undefined,
  messages: number,
  summary: string,
): Line {
  const where = anchor ? `"${anchor}"` : "an earlier point";
  const count = `${messages} ${messages === 1 ? "message" : "messages"} summarized`;
  return {
    text: `Jumped back to ${where} · ${count}`,
    level: "info",
    more: summary,
  };
}

function firstLine(text: string, level: LineLevel): Line | undefined {
  const full = text.trim();
  if (full === "") return undefined;
  const [first = "", ...rest] = full.split("\n");
  return rest.length === 0
    ? { text: first, level }
    : { text: first, level, more: full };
}

/** The line of an entry, or undefined when a person has nothing to read in it. */
export function lineOf(entry: LineSource): Line | undefined {
  if (entry.type === "custom_message") {
    if (entry.display !== true) return undefined;
    const text = extractTextContent(entry.content);
    const details = (entry.details ?? {}) as Record<string, unknown>;
    if (entry.customType === SUMMARY_REQUEST_CUSTOM_TYPE) {
      return {
        text: buildSummaryRequestRow(
          details as Parameters<typeof buildSummaryRequestRow>[0],
        ),
        level: "info",
        more: text,
      };
    }
    const failed =
      entry.customType === REWIND_CUSTOM_TYPE && details.status === "failed";
    return firstLine(text, failed ? "error" : "info");
  }
  if (entry.type !== "custom") return undefined;
  const data = (entry.data ?? {}) as Record<string, unknown>;
  if (entry.customType === REWIND_OUTCOME_CUSTOM_TYPE) {
    return data.status === "failed" || data.status === "aborted"
      ? {
          text: buildRewindOutcomeRow(data as unknown as RewindOutcomeData),
          level: "error",
        }
      : undefined;
  }
  if (typeof data.text !== "string") return undefined;
  if (entry.customType === REWIND_CACHE_NOTE_TYPE) {
    return data.display === true
      ? { text: data.text, level: "warning" }
      : undefined;
  }
  return entry.customType === IDLE_REWIND_NOTE_TYPE
    ? { text: data.text, level: "info" }
    : undefined;
}
