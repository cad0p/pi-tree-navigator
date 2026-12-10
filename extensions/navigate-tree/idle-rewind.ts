/**
 * idle-rewind — the idle rewind (#153).
 *
 * After `maxBackgroundWait` idle (counted from the start of the last provider
 * request) no background work can still wake the session: every provider
 * wakes it within `maxBackgroundWait` of the tool call that started the work,
 * and all such calls ran before that request. The next turn is the user's,
 * after the prompt cache expired. So, while the cache is still warm, the
 * agent is asked to rewind: the summary turn reads the cache, and the user's
 * next reply re-bills a small context instead of the whole one.
 *
 * Pure copy builders and constants. No pi runtime imports; the wiring
 * (timer, checks, delivery) lives in `index.ts`.
 */

import { TOOL_NAME } from "./helpers.ts";
import { PERSIST_THEN_REWIND } from "./rewind-hint.ts";

/** The agent-facing idle message (persisted, displayed, starts a turn). */
export const IDLE_REWIND_CUSTOM_TYPE = "navigate-tree-idle-rewind";

/** The TUI-only cost note: a custom entry, never in context. */
export const IDLE_REWIND_NOTE_TYPE = "navigate-tree-idle-rewind-note";

/**
 * pi's idle cache warming stops this many minutes after the last real
 * request (`CACHE_WARMING_MAX_IDLE_AGE_MS`, pi 1.3+). A longer wait finds the
 * cache cold.
 */
export const PI_IDLE_WARMING_MINUTES = 30;

/**
 * Delay of the second check before sending: a provider may drop its item
 * shortly before its wake arrives (pi-background-work README, "Consumers").
 */
export const IDLE_REWIND_CONFIRM_DELAY_MS = 1_000;

/** The note prints a cost only from this many dollars up. */
export const IDLE_REWIND_MIN_NOTE_COST = 0.01;

/** `30` → "30m", `0.5` → "30s", `2.25` → "2.3m". */
export function formatIdleMinutes(minutes: number): string {
  if (minutes < 1) return `${Math.max(1, Math.round(minutes * 60))}s`;
  return `${Number(minutes.toFixed(1))}m`;
}

/**
 * The idle message (#153). States why now (the next turn is the user's, on a
 * cold cache), then the same ask as the context hint, then the rewind
 * targets. No token counts (#114).
 */
export function buildIdleRewindText(
  minutes: number,
  anchorTable: string,
): string {
  return `[${TOOL_NAME} idle] No activity for ${formatIdleMinutes(minutes)} and no background work is pending, so the next turn will be the user's, after the prompt cache expires. ${PERSIST_THEN_REWIND}\n${anchorTable}`;
}

/**
 * The TUI note (#153), shown only with pi's cache-miss notices on. `missCost`
 * is the latest `cache_warming_decision` of the idle stretch; printed from
 * `IDLE_REWIND_MIN_NOTE_COST` up.
 */
export function buildIdleRewindNoteText(
  minutes: number,
  missCost?: number,
): string {
  const cost =
    missCost !== undefined &&
    Number.isFinite(missCost) &&
    missCost >= IDLE_REWIND_MIN_NOTE_COST
      ? ` (~$${missCost.toFixed(2)})`
      : "";
  return `${TOOL_NAME}: rewinding after ${formatIdleMinutes(minutes)} idle to avoid a cache miss on your next reply${cost}`;
}

/**
 * The last line of the done message of a rewind the idle message started
 * (#153), in place of "Your next action is …": nobody is waiting on the
 * Next Steps, the user is.
 */
export const IDLE_REWIND_DONE_TEXT =
  "The user has not replied since before the rewind. Restate what you need from them, if anything, then end your turn.";

/**
 * One TUI warning (#153) when the cache is likely cold by the time the idle
 * rewind fires: pi's `cacheWarming` is not `"idle"`, or `maxBackgroundWait` is
 * past pi's idle warming window. It still fires. `undefined` when neither.
 */
export function buildIdleRewindWarning(
  minutes: number,
  cacheWarming: string,
): string | undefined {
  const when = `the idle rewind fires after maxBackgroundWait (${formatIdleMinutes(minutes)})`;
  if (cacheWarming !== "idle") {
    return `${TOOL_NAME}: ${when}, but pi's cacheWarming is "${cacheWarming}", not "idle": the prompt cache expires a few minutes after the last reply, so the rewind may miss it.`;
  }
  if (minutes > PI_IDLE_WARMING_MINUTES) {
    return `${TOOL_NAME}: ${when}, but pi keeps the prompt cache warm for only ${PI_IDLE_WARMING_MINUTES}m after the last request, so the rewind may miss it.`;
  }
  return undefined;
}
