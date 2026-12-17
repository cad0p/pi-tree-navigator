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
 * Pure copy builders, constants and the expected-savings gate (#157). No pi
 * runtime imports (prices come in as a function); the wiring (timer, checks,
 * delivery) lives in `index.ts`.
 */

import { TOOL_NAME } from "./helpers.ts";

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

/**
 * The note prints a cost only from this many dollars up. A floor below what
 * a fired rewind can produce, by construction: the gate's $0.01 over the
 * 0.65 return probability means `missAvoided` is at least $0.0154, and the
 * note prints two decimals, so the smallest figure it can show is (~$0.02).
 * Belt and braces rather than a reachable branch (#171).
 */
export const IDLE_REWIND_MIN_NOTE_COST = 0.005;

/** `30` → "30m", `0.5` → "30s", `2.25` → "2.3m". */
export function formatIdleMinutes(minutes: number): string {
  if (minutes < 1) return `${Math.max(1, Math.round(minutes * 60))}s`;
  return `${Number(minutes.toFixed(1))}m`;
}

/**
 * The idle message's ask (#173). The context hint's `PERSIST_THEN_REWIND`
 * asks for the oldest *appropriate* anchor: the one that frees enough
 * context to keep working. Idle has no work left to keep going. The only
 * cost left is the cache miss when the user resumes the thread, and it falls
 * with the context left behind, so the ask is the lowest-context anchor.
 */
export const IDLE_REWIND_PERSIST_THEN_REWIND =
  "Persist what matters to files now, then rewind to a low-context anchor to save cost on the cache miss when the user resumes this thread.";

/**
 * The idle message (#153). States why now (the next turn is the user's, on a
 * cold cache), then the idle ask (#173), then the rewind targets. No token
 * counts (#114).
 */
export function buildIdleRewindText(
  minutes: number,
  anchorTable: string,
): string {
  return `[${TOOL_NAME} idle] No activity for ${formatIdleMinutes(minutes)} and no background work is pending, so the next turn will be the user's, after the prompt cache expires. ${IDLE_REWIND_PERSIST_THEN_REWIND}\n${anchorTable}`;
}

/**
 * The TUI note (#153), shown only with pi's cache-miss notices on. `missCost`
 * is the gate's `missAvoided` (#157): how much more the user's cold return
 * would cost without the rewind. Printed from `IDLE_REWIND_MIN_NOTE_COST` up.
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

// -----------------------------------------------------------------------------
// Expected savings (#157)
// -----------------------------------------------------------------------------

/**
 * Chance that the user replies at all once the cache is cold. Measured on
 * 2026-12-10 from local sessions with `scripts/idle-return-rate.cjs`: 65.5%
 * of the idle stretches (≥ 30 min) of root sessions with at least two user
 * messages ended with a user message.
 */
export const IDLE_REWIND_RETURN_PROBABILITY = 0.65;

/**
 * The idle rewind fires only when it is expected to save at least this many
 * dollars. pi's `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS` is $0.05; this floor
 * is a fifth of it (#171), because the gate is absolute dollars against a
 * per-token price: at $0.05 a model priced 15-20× below Opus needed a 300k
 * prompt to fire (Opus 5.5: 43k), so the feature never ran there. $0.01
 * fires on that cheap model's ordinary contexts (80k at $0.3/M input; the
 * expected saving at 100k is 3.1× the rewind's own cost) and still skips a
 * model ~80× below Opus at a 200k context (it would fire from ~478k).
 */
export const IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS = 0.01;

/** The summary's share of the context after the rewind (~4,000 chars). */
export const IDLE_REWIND_SUMMARY_TOKENS = 1_200;

/**
 * Written to the cache on the turn after the rewind: the summary and the done
 * message. Since #159 the kept context before them is a cache read.
 */
export const IDLE_REWIND_APPENDED_TOKENS = 2_000;

/** Output of the three turns: the rewind call, the summary, the restated ask. */
export const IDLE_REWIND_OUTPUT_TOKENS = {
  idle: 300,
  summary: 1_500,
  after: 200,
} as const;

/** Token counts an {@link IdleRewindPrice} prices; absent fields are 0. */
export interface IdleRewindTokens {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/**
 * Dollar price of one request with these tokens, for the session's model
 * (pi-ai's `calculateCost(model, usage).total`). One call per request, so
 * tiered prices see each request's own size.
 */
export type IdleRewindPrice = (tokens: IdleRewindTokens) => number;

export interface IdleRewindEconomics {
  /** The last request's prompt size. */
  promptTokens: number;
  /** The context after the rewind: kept tokens plus the summary. */
  afterTokens: number;
  /** How much more the user's cold return costs without the rewind. */
  missAvoided: number;
  /** The idle turn, the summary turn and the turn after the rewind. */
  rewindCost: number;
  returnProbability: number;
  expectedSavings: number;
  economicsAvailable: boolean;
  fire: boolean;
}

/**
 * Whether the idle rewind pays for itself (#157), with pi's cache-warming
 * model: `returnProbability × missAvoided − rewindCost ≥`
 * {@link IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS} (pi's floor is $0.05, ours
 * $0.01 since #171).
 *
 * - The user's return after the cache expired writes the whole prompt
 *   (`cacheWrite`, or `input` when the model has no cache-write price):
 *   P without the rewind, S = P − savings + summary with it.
 * - The rewind costs the idle turn and the summary turn (each a cache read
 *   of P) and the turn after it (a cache read of the kept context and a
 *   write of the appended summary and done message), plus their output.
 *
 * Unavailable (no prices, or no prompt size) never fires, like pi's
 * "cache economics unavailable".
 */
export function evaluateIdleRewind(
  promptTokens: number,
  savingsTokens: number,
  price: IdleRewindPrice,
  hasCacheWritePrice: boolean,
): IdleRewindEconomics {
  const p = Math.max(0, promptTokens);
  const kept = Math.max(0, p - Math.max(0, savingsTokens));
  const after = Math.min(p, kept + IDLE_REWIND_SUMMARY_TOKENS);
  const write = (tokens: number): IdleRewindTokens =>
    hasCacheWritePrice ? { cacheWrite: tokens } : { input: tokens };
  const missFull = price(write(p));
  const missAvoided = Math.max(0, missFull - price(write(after)));
  const rewindCost =
    price({ cacheRead: p, output: IDLE_REWIND_OUTPUT_TOKENS.idle }) +
    price({ cacheRead: p, output: IDLE_REWIND_OUTPUT_TOKENS.summary }) +
    price({
      cacheRead: kept,
      ...write(IDLE_REWIND_APPENDED_TOKENS),
      output: IDLE_REWIND_OUTPUT_TOKENS.after,
    });
  const expectedSavings =
    IDLE_REWIND_RETURN_PROBABILITY * missAvoided - rewindCost;
  const economicsAvailable =
    p > 0 &&
    Number.isFinite(missFull) &&
    missFull > 0 &&
    Number.isFinite(rewindCost);
  return {
    promptTokens: p,
    afterTokens: after,
    missAvoided,
    rewindCost,
    returnProbability: IDLE_REWIND_RETURN_PROBABILITY,
    expectedSavings,
    economicsAvailable,
    fire:
      economicsAvailable &&
      expectedSavings >= IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS,
  };
}
