/**
 * rewind-cache — the cache miss of the first turn after a rewind (#158).
 *
 * After a rewind lands, the next request sends the kept context (everything
 * up to the anchor) followed by what the rewind appended: the branch summary,
 * the done message, any re-appended late input. The kept part was sent
 * before, so it should be a cache read. pi's own miss detector
 * (`core/cache-stats.js`) resets at every `branch_summary` entry and treats
 * the whole prompt as new content, so a miss there is never reported.
 *
 * This module computes that miss the way pi's `detectMiss` does, with the
 * kept part as the expected cached prefix. Pure: no pi runtime imports; the
 * wiring (`message_end`, the TUI note) lives in `index.ts`.
 */

import { TOOL_NAME } from "./helpers.ts";

/** The TUI-only note: a custom entry, never in context. */
export const REWIND_CACHE_NOTE_TYPE = "navigate-tree-rewind-cache-miss";

/** pi's `NOISE_FLOOR_TOKENS` (`core/cache-stats.js`): breakpoint granularity. */
export const CACHE_MISS_NOISE_FLOOR_TOKENS = 1024;

/**
 * pi's interactive `addCacheMissNotice` shows a miss only from this many
 * tokens, or from {@link CACHE_MISS_NOTICE_MIN_COST} dollars.
 */
export const CACHE_MISS_NOTICE_MIN_TOKENS = 20_000;

/** See {@link CACHE_MISS_NOTICE_MIN_TOKENS}. */
export const CACHE_MISS_NOTICE_MIN_COST = 0.1;

/** pi's `CACHE_TTL_MS`: a longer gap is the likely cause of a miss. */
export const CACHE_TTL_MS = 5 * 60 * 1000;

/** The provider usage of the turn after the rewind (pi-ai `Usage`). */
export interface RewindCacheUsage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { input?: number; cacheRead?: number; cacheWrite?: number };
}

/** A counted miss: the note's data. */
export interface RewindCacheMiss {
  /** `input + cacheRead + cacheWrite` of the turn after the rewind. */
  promptTokens: number;
  /** Estimate of what the rewind appended (summary, done message, late input). */
  newTokens: number;
  cacheRead: number;
  cacheWrite: number;
  /** Kept tokens billed as input or cache write instead of a cache read. */
  missedTokens: number;
  /** `missedTokens` × (paid rate − read rate), in dollars. */
  missedCost: number;
  /** Time since the previous request (the summary request). */
  idleMs: number;
}

const n = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

/**
 * The miss of the turn after a rewind, or `undefined` when nothing is
 * counted: no prompt, no cache activity on a provider that never reported
 * any, or a miss at or below pi's noise floor.
 *
 * Mirrors pi's `detectMiss`: the paid rate comes from this message's own
 * cost breakdown (input and cache write), the read rate from its cache reads
 * or, without any, from `readPricePerToken`.
 */
export function computeRewindCacheMiss(
  usage: RewindCacheUsage,
  newTokens: number,
  opts: {
    /** The summary request reported cache activity (pi's `reportedCache`). */
    reportedCache: boolean;
    /** The model's cache-read price per token, for a turn with no reads. */
    readPricePerToken?: number;
    idleMs: number;
  },
): RewindCacheMiss | undefined {
  const input = n(usage.input);
  const cacheRead = n(usage.cacheRead);
  const cacheWrite = n(usage.cacheWrite);
  const promptTokens = input + cacheRead + cacheWrite;
  if (promptTokens <= 0) return undefined;
  if (cacheRead + cacheWrite === 0 && !opts.reportedCache) return undefined;
  const fresh = Math.max(0, Math.round(newTokens));
  const missedTokens = promptTokens - fresh - cacheRead;
  if (missedTokens <= CACHE_MISS_NOISE_FLOOR_TOKENS) return undefined;
  const paidTokens = input + cacheWrite;
  const paidPerToken =
    paidTokens > 0
      ? (n(usage.cost?.input) + n(usage.cost?.cacheWrite)) / paidTokens
      : 0;
  const readPerToken =
    cacheRead > 0
      ? n(usage.cost?.cacheRead) / cacheRead
      : n(opts.readPricePerToken);
  return {
    promptTokens,
    newTokens: fresh,
    cacheRead,
    cacheWrite,
    missedTokens,
    missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
    idleMs: Math.max(0, n(opts.idleMs)),
  };
}

/** pi's footer `formatTokens`: `950`, `2.7k`, `26k`, `1.2M`. */
export function formatTokenCount(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

/** pi's display threshold for its own cache-miss notices. */
export function rewindCacheMissWorthShowing(miss: RewindCacheMiss): boolean {
  return (
    miss.missedTokens >= CACHE_MISS_NOTICE_MIN_TOKENS ||
    miss.missedCost >= CACHE_MISS_NOTICE_MIN_COST
  );
}

/**
 * The note, in pi's cache-miss notice wording: the cost from a cent up, the
 * idle time when the gap since the summary request is past the cache TTL.
 */
export function buildRewindCacheMissText(miss: RewindCacheMiss): string {
  const cost =
    miss.missedCost >= 0.01 ? ` (~$${miss.missedCost.toFixed(2)})` : "";
  const idle =
    miss.idleMs >= CACHE_TTL_MS
      ? ` after ${Math.round(miss.idleMs / 60_000)}m idle`
      : "";
  return `${TOOL_NAME}: cache miss on the turn after the rewind${idle}: ${formatTokenCount(miss.missedTokens)} kept tokens re-billed${cost}`;
}
