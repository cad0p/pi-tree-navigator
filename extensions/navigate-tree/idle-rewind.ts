/**
 * idle-rewind — the idle rewind (#153).
 *
 * After `maxBackgroundWait` idle (counted from the start of the last provider
 * request) the prompt cache is about to expire, and the next turn, whoever
 * starts it, re-bills the whole context. So, while the cache is still warm,
 * the agent is asked to rewind: the summary turn reads the cache, and the next
 * turn re-bills a small context. Work in the background doesn't hold it back:
 * it goes on, and its result comes to the shortened session.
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
 * Delay of the second check before sending: a timer or an agent that ends at
 * this very moment starts its turn first.
 */
export const IDLE_REWIND_CONFIRM_DELAY_MS = 1_000;

/**
 * The note prints a cost only from this many dollars up, and names no sum
 * below it (#253). The branch is live: a model cheap enough carries a floor
 * of a fraction of a cent ({@link IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS_TOKENS}
 * at its own price), so a fired rewind on it can spare less than half a cent,
 * and two decimals would print `(~$0.00)` — "no dollar sum" reads truer than
 * "$0.00" does. Until #253 the floor was dead code: an absolute $0.01 over
 * the 0.65 return probability meant `missAvoided` was at least $0.0154.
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
  "Persist what matters to files now. After the files are written, rewind to a low-context anchor in a call of its own (no other tool call in the same message or script), to save cost on the cache miss when the user resumes this thread.";

/**
 * The idle message (#153). States why now (the cache is about to expire) and
 * that background work needs no waiting for, then the idle ask (#173), then the rewind targets. No token
 * counts (#114).
 */
export function buildIdleRewindText(
  minutes: number,
  anchorTable: string,
): string {
  return `[${TOOL_NAME} idle] No activity for ${formatIdleMinutes(minutes)} and the prompt cache expires soon. Work that still runs in the background goes on, and its result comes to this session after the rewind: don't wait for it or stop it. ${IDLE_REWIND_PERSIST_THEN_REWIND}\n${anchorTable}`;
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
// Is the cache warm when the timer fires? (#181)
// -----------------------------------------------------------------------------

/**
 * What the session knows about its prompt cache when the idle timer fires
 * (#181). Every field is optional, and an unknown fact never reads as cold:
 * a session that cannot tell keeps the warm price, as before.
 */
export interface IdleCacheFacts {
  /** pi's `cacheWarming` setting: only `"idle"` refreshes between turns. */
  cacheWarming?: string;
  /**
   * Whether pi can replay the session's last request with a one-token output
   * cap (`isCacheWarmingReplayable`, pi-ai): an Anthropic request with
   * thinking on is replayable only when the model sets
   * `compat.forceAdaptiveThinking`.
   */
  replayable?: boolean;
  /**
   * Whether pi's own warming keeps the entry alive at this prompt size
   * (`evaluateCacheWarming(model, promptTokens, "idle").action`): pi stops by
   * itself when a refresh would not save its $0.05, and then nothing refreshes
   * however the mode is set.
   */
  piWarms?: boolean;
  /** Lifetime of the cache entry the last request wrote, in ms. */
  ttlMs?: number;
}

/**
 * Whether the prompt cache is still warm `minutes` after the last request,
 * i.e. whether the idle turn reads the cache or writes it (#181).
 *
 * A known lifetime decides it: pi refreshes at 90% of the entry's lifetime
 * while warming applies, so the last refresh it can still send
 * ({@link PI_IDLE_WARMING_MINUTES} in) leaves an entry that outlives that
 * horizon by one lifetime. Warming applies only when pi's mode is `"idle"`
 * and the request can be replayed; otherwise nothing refreshes and the only
 * entry left is the one the request itself wrote.
 *
 * An unknown lifetime, an unknown `cacheWarming` (pi without `getSettings`,
 * so neither "off" nor "streaming") or an unknown `replayable` (a host that
 * cannot name the thinking level) keep the warm price: the gate must not skip
 * a wake that pays.
 */
export function isIdleCacheWarm(
  minutes: number,
  facts: IdleCacheFacts,
): boolean {
  const ttl = facts.ttlMs;
  if (ttl === undefined || !Number.isFinite(ttl) || ttl <= 0) return true;
  // A known lifetime decides: the wait only matters through the last refresh
  // pi can still send. With warming off, or a request pi cannot replay,
  // nothing refreshes, so only the request's own entry is left - and a long
  // retention (an hour) outlives the wait on its own.
  const warmingApplies =
    facts.cacheWarming !== "off" &&
    facts.cacheWarming !== "streaming" &&
    facts.replayable !== false &&
    facts.piWarms !== false;
  const horizonMs = warmingApplies ? PI_IDLE_WARMING_MINUTES * 60_000 : 0;
  return minutes * 60_000 <= horizonMs + ttl;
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
 * The idle rewind fires only when the rewind is expected to save at least
 * the price of this many tokens at the session model's own cache-write price
 * (`input` when the model has none) (#253).
 *
 * It is a number of tokens and not a sum of money because a dollar floor is
 * absolute against a per-token price, so it quietly selects a price tier: the
 * fixed $0.01 this floor was (#171) asked a $0.3/M model for a 79k prompt
 * where Opus 5.5 fired at 29k, and mistral-5-flash for 146k (5k kept, both).
 * Priced in tokens the floor travels with the model, and only the ratios
 * between its prices still move the firing point — never how expensive the
 * model is: a model that costs twice what Opus does fires at exactly the same
 * prompt, and this floor is $0.06 on a $30/M model and $0.0002 on a $0.1/M
 * one (the same decision, at a different size).
 *
 * 2,000 tokens at Opus 5.5's $5/M cache write is exactly $0.01, so Opus fires
 * where it fired before; the same 2,000 tokens at the other prices put the
 * rest of the fleet at about the same chat length (README has the table).
 */
export const IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS_TOKENS = 2_000;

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
  /** Whether the prompt cache is still warm when the idle turn goes out. */
  warmAtFire: boolean;
  /** The context after the rewind: kept tokens plus the summary. */
  afterTokens: number;
  /** How much more the user's cold return costs without the rewind. */
  missAvoided: number;
  /** The idle turn, the summary turn and the turn after the rewind. */
  rewindCost: number;
  /**
   * What the rewind must save to fire: the price of
   * {@link IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS_TOKENS} at this model's own
   * cache-write price (#253).
   */
  minimumExpectedSavings: number;
  returnProbability: number;
  expectedSavings: number;
  economicsAvailable: boolean;
  fire: boolean;
}

/**
 * Whether the idle rewind pays for itself (#157), with pi's cache-warming
 * model: `returnProbability × missAvoided − rewindCost ≥` the price of
 * {@link IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS_TOKENS} at the model's own
 * cache-write price (#253) — a positive expected saving, whatever the model
 * costs. pi's own cache-warming floor stays a flat $0.05.
 *
 * - The user's return after the cache expired writes the whole prompt
 *   (`cacheWrite`, or `input` when the model has no cache-write price):
 *   P without the rewind, S = P − savings + summary with it.
 * - The rewind costs the idle turn, the summary turn and the turn after it,
 *   plus their output. The turn after it reads the kept context and writes
 *   the appended summary and done message. The first two turns read P from
 *   the cache **while it is warm**; on a cache that expired before the timer
 *   fires (`warmAtFire` false, see {@link isIdleCacheWarm}) the idle turn
 *   writes the whole prompt instead and the summary turn reads that entry
 *   back, so the miss is paid once, on the idle turn (#181).
 *
 * Unavailable (no prices, or no prompt size) never fires, like pi's
 * "cache economics unavailable".
 */
export function evaluateIdleRewind(
  promptTokens: number,
  savingsTokens: number,
  price: IdleRewindPrice,
  hasCacheWritePrice: boolean,
  warmAtFire = true,
): IdleRewindEconomics {
  const p = Math.max(0, promptTokens);
  const kept = Math.max(0, p - Math.max(0, savingsTokens));
  const after = Math.min(p, kept + IDLE_REWIND_SUMMARY_TOKENS);
  const write = (tokens: number): IdleRewindTokens =>
    hasCacheWritePrice ? { cacheWrite: tokens } : { input: tokens };
  const missFull = price(write(p));
  const missAvoided = Math.max(0, missFull - price(write(after)));
  const minimumExpectedSavings = price(
    write(IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS_TOKENS),
  );
  // A cold idle turn writes the prompt the expired entry held; the summary
  // turn, one turn later, reads that entry back.
  const idleTurn = warmAtFire ? { cacheRead: p } : write(p);
  const rewindCost =
    price({ ...idleTurn, output: IDLE_REWIND_OUTPUT_TOKENS.idle }) +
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
    warmAtFire,
    afterTokens: after,
    missAvoided,
    rewindCost,
    minimumExpectedSavings,
    returnProbability: IDLE_REWIND_RETURN_PROBABILITY,
    expectedSavings,
    economicsAvailable,
    fire: economicsAvailable && expectedSavings >= minimumExpectedSavings,
  };
}
