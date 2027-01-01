/**
 * Tests for the idle-rewind copy builders (#153) and the expected-savings
 * gate (#157). Byte-exact: the strings
 * are model-facing (the message, the done line) or user-facing (the note,
 * the warning).
 */

import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildIdleRewindNoteText,
  buildIdleRewindText,
  buildIdleRewindWarning,
  evaluateIdleRewind,
  formatIdleMinutes,
  IDLE_REWIND_APPENDED_TOKENS,
  IDLE_REWIND_CUSTOM_TYPE,
  IDLE_REWIND_DONE_TEXT,
  IDLE_REWIND_MIN_NOTE_COST,
  IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS_TOKENS,
  IDLE_REWIND_NOTE_TYPE,
  IDLE_REWIND_OUTPUT_TOKENS,
  IDLE_REWIND_PERSIST_THEN_REWIND,
  IDLE_REWIND_RETURN_PROBABILITY,
  IDLE_REWIND_SUMMARY_TOKENS,
  type IdleRewindPrice,
  isIdleCacheWarm,
  PI_IDLE_WARMING_MINUTES,
} from "./idle-rewind.ts";
import { buildRewindDoneText } from "./index.ts";
import { buildRewindHintText, PERSIST_THEN_REWIND } from "./rewind-hint.ts";

describe("idle-rewind copy (#153)", () => {
  it("custom types", () => {
    assert.equal(IDLE_REWIND_CUSTOM_TYPE, "navigate-tree-idle-rewind");
    assert.equal(IDLE_REWIND_NOTE_TYPE, "navigate-tree-idle-rewind-note");
    assert.equal(PI_IDLE_WARMING_MINUTES, 30);
  });

  it("the context hint's ask, unchanged by #173", () => {
    assert.equal(
      PERSIST_THEN_REWIND,
      "Persist what matters to files now. After the files are written, rewind to the oldest appropriate anchor in a call of its own (no other tool call in the same message or script).",
    );
    assert.equal(
      buildRewindHintText(95.2, 1_000_000, "TABLE"),
      "[navigate_tree hint] Context is at 95.2% of 1.0M. Persist what matters to files now. After the files are written, rewind to the oldest appropriate anchor in a call of its own (no other tool call in the same message or script).\nTABLE",
    );
  });

  it("formats minutes", () => {
    assert.equal(formatIdleMinutes(30), "30m");
    assert.equal(formatIdleMinutes(2.25), "2.3m");
    assert.equal(formatIdleMinutes(1), "1m");
    assert.equal(formatIdleMinutes(0.5), "30s");
    assert.equal(formatIdleMinutes(0.001), "1s");
  });

  it("the idle message asks for a low-context anchor, not the hint's ask (#173)", () => {
    assert.equal(
      IDLE_REWIND_PERSIST_THEN_REWIND,
      "Persist what matters to files now. After the files are written, rewind to a low-context anchor in a call of its own (no other tool call in the same message or script), to save cost on the cache miss when the user resumes this thread.",
    );
    const text = buildIdleRewindText(30, "TABLE");
    assert.equal(
      text,
      "[navigate_tree idle] No activity for 30m and the prompt cache expires soon. Work that still runs in the background goes on, and its result comes to this session after the rewind: don't wait for it or stop it. Persist what matters to files now. After the files are written, rewind to a low-context anchor in a call of its own (no other tool call in the same message or script), to save cost on the cache miss when the user resumes this thread.\nTABLE",
    );
    // The two asks are distinct: the hint keeps "the oldest appropriate anchor".
    assert.ok(!text.includes(PERSIST_THEN_REWIND));
  });

  it("the note, with a cost from half a cent up (#171)", () => {
    const base =
      "navigate_tree: rewinding after 30m idle to avoid a cache miss on your next reply";
    assert.equal(buildIdleRewindNoteText(30), base);
    assert.equal(buildIdleRewindNoteText(30, 0.0049), base);
    assert.equal(buildIdleRewindNoteText(30, Number.NaN), base);
    // Two decimals round half a cent up to a cent.
    assert.equal(buildIdleRewindNoteText(30, 0.005), `${base} (~$0.01)`);
    assert.equal(buildIdleRewindNoteText(30, 0.0099), `${base} (~$0.01)`);
    assert.equal(buildIdleRewindNoteText(30, 1.004), `${base} (~$1.00)`);
  });

  it("the cold-cache warning", () => {
    assert.equal(buildIdleRewindWarning(30, "idle"), undefined);
    assert.equal(buildIdleRewindWarning(5, "idle"), undefined);
    assert.equal(
      buildIdleRewindWarning(30.5, "idle"),
      "navigate_tree: the idle rewind fires after maxBackgroundWait (30.5m), but pi keeps the prompt cache warm for only 30m after the last request, so the rewind may miss it.",
    );
    assert.equal(
      buildIdleRewindWarning(45, "off"),
      'navigate_tree: the idle rewind fires after maxBackgroundWait (45m), but pi\'s cacheWarming is "off", not "idle": the prompt cache expires a few minutes after the last reply, so the rewind may miss it.',
    );
  });

  it("the done line replaces the next action, not the quotes", () => {
    assert.equal(
      IDLE_REWIND_DONE_TEXT,
      "The user has not replied since before the rewind. Restate what you need from them, if anything, then end your turn.",
    );
    const pending = {
      rewindTo: "start",
      newLabel: "done",
      beforeTokens: 50_000,
      contextWindow: 1_000_000,
    };
    const facts = {
      latest: {
        text: "is it sorted?",
        timestamp: "2026-12-10T01:21:00Z",
        id: "abcd1234",
      },
      nextStep: "Answer the user.",
    };
    const usual = buildRewindDoneText(pending, 10_000, facts);
    const idle = buildRewindDoneText(pending, 10_000, { ...facts, idle: true });
    assert.ok(
      usual.endsWith(
        'Your next action is Next Steps item 1: "Answer the user."',
      ),
    );
    assert.equal(
      idle,
      usual.replace(
        'Your next action is Next Steps item 1: "Answer the user."',
        IDLE_REWIND_DONE_TEXT,
      ),
    );
    // Late input is the user's reply: the usual "Then …" line stays.
    const late = buildRewindDoneText(pending, 10_000, {
      ...facts,
      idle: true,
      lateCount: 1,
    });
    assert.ok(!late.includes(IDLE_REWIND_DONE_TEXT));
  });
});

describe("idle-rewind expected savings (#157)", () => {
  // Opus 5.5, $/M: input 4, output 20, cache read 0.2, cache write 5.
  const OPUS = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
  const linear =
    (rates: typeof OPUS): IdleRewindPrice =>
    (t) =>
      ((t.input ?? 0) * rates.input +
        (t.output ?? 0) * rates.output +
        (t.cacheRead ?? 0) * rates.cacheRead +
        (t.cacheWrite ?? 0) * rates.cacheWrite) /
      1_000_000;
  const opus = linear(OPUS);
  const near = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

  it("constants mirror pi's cache warming and the measured return rate", () => {
    assert.equal(IDLE_REWIND_RETURN_PROBABILITY, 0.65);
    assert.equal(IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS_TOKENS, 2_000);
    assert.equal(IDLE_REWIND_MIN_NOTE_COST, 0.005);
    assert.equal(IDLE_REWIND_SUMMARY_TOKENS, 1_200);
    assert.equal(IDLE_REWIND_APPENDED_TOKENS, 2_000);
    assert.deepEqual(IDLE_REWIND_OUTPUT_TOKENS, {
      idle: 300,
      summary: 1_500,
      after: 200,
    });
  });

  it("prices the three turns and the avoided miss", () => {
    // P 70k, 44k collapsed: K 26k, S 27.2k.
    const e = evaluateIdleRewind(70_000, 44_000, opus, true);
    assert.equal(e.promptTokens, 70_000);
    assert.equal(e.afterTokens, 27_200);
    near(e.missAvoided, (5 * (70_000 - 27_200)) / 1e6);
    near(
      e.rewindCost,
      (0.2 * 70_000 + 20 * 300) / 1e6 +
        (0.2 * 70_000 + 20 * 1_500) / 1e6 +
        (0.2 * 26_000 + 5 * 2_000 + 20 * 200) / 1e6,
    );
    near(e.expectedSavings, 0.65 * e.missAvoided - e.rewindCost);
    assert.equal(e.returnProbability, 0.65);
    assert.equal(e.economicsAvailable, true);
    assert.equal(e.fire, true);
  });

  it("the floor is the model's own price for 2,000 tokens (#253)", () => {
    // 2,000 tokens at Opus 5.5's $5/M cache write is the $0.01 it was.
    near(
      evaluateIdleRewind(70_000, 44_000, opus, true).minimumExpectedSavings,
      0.01,
    );
    // A model with no cache-write price pays for them at its input price:
    // deepseek-v4.1-flash, $0.3/M.
    const cheap = linear({
      input: 0.3,
      output: 1.2,
      cacheRead: 0.007,
      cacheWrite: 0,
    });
    near(
      evaluateIdleRewind(70_000, 44_000, cheap, false).minimumExpectedSavings,
      2_000 * 0.3e-6,
    );
  });

  it("twice the prices of a model fire at the same prompt (#253)", () => {
    // The floor is a token count, so it scales with the model: a model that
    // costs twice what Opus 5.5 does needs the same prompt, not twice as many
    // tokens (a fixed $0.01 would have asked for more).
    const twice = linear({
      input: 2 * OPUS.input,
      output: 2 * OPUS.output,
      cacheRead: 2 * OPUS.cacheRead,
      cacheWrite: 2 * OPUS.cacheWrite,
    });
    const opusAt = evaluateIdleRewind(54_000, 28_000, opus, true);
    const twiceAt = evaluateIdleRewind(54_000, 28_000, twice, true);
    near(twiceAt.minimumExpectedSavings, 2 * opusAt.minimumExpectedSavings);
    near(twiceAt.expectedSavings, 2 * opusAt.expectedSavings);
    assert.equal(opusAt.fire, true);
    assert.equal(twiceAt.fire, true);
    assert.equal(evaluateIdleRewind(53_000, 27_000, twice, true).fire, false);
    // What still moves it is a price RATIO, not the level: a cache read at
    // 20% of the write price pays back less of the same saved prompt.
    const dearRead = linear({ ...OPUS, cacheRead: 1 });
    assert.equal(
      evaluateIdleRewind(54_000, 28_000, dearRead, true).fire,
      false,
    );
  });

  it("Opus break-even: 54k fires, 53k does not (26k kept)", () => {
    assert.equal(evaluateIdleRewind(54_000, 28_000, opus, true).fire, true);
    assert.equal(evaluateIdleRewind(53_000, 27_000, opus, true).fire, false);
  });

  it("a cheap model's fired wake names no dollar sum (#253)", () => {
    // ministral-3b-latest, $/M: input 0.1, output 0.1, cache read 0.01, no
    // cache write. Priced in tokens the floor is $0.0002 for it, so it fires
    // at 24k with 5k kept, where the miss it avoids is worth $0.0018 — and
    // the note then names no sum at all rather than (~$0.00).
    const tiny = linear({
      input: 0.1,
      output: 0.1,
      cacheRead: 0.01,
      cacheWrite: 0,
    });
    const e = evaluateIdleRewind(24_000, 19_000, tiny, false);
    assert.equal(e.fire, true);
    assert.ok(e.minimumExpectedSavings > 0);
    assert.ok(e.missAvoided > 0);
    assert.ok(e.missAvoided < IDLE_REWIND_MIN_NOTE_COST);
    const base =
      "navigate_tree: rewinding after 30m idle to avoid a cache miss on your next reply";
    assert.equal(buildIdleRewindNoteText(30, e.missAvoided), base);
    assert.ok(!buildIdleRewindNoteText(30, e.missAvoided).includes("$"));
  });

  it("a small context does not pay, past the token floor", () => {
    const e = evaluateIdleRewind(12_000, 6_000, opus, true);
    assert.equal(e.economicsAvailable, true);
    assert.equal(e.fire, false);
    assert.ok(e.expectedSavings < 0.01);
  });

  it("fires on a cheap model the $0.05 floor skipped (#171)", () => {
    // deepseek-v4.1-flash on the mistral provider, $/M: input 0.3, output
    // 1.2, cache read 0.007, no cache write.
    const cheap = linear({
      input: 0.3,
      output: 1.2,
      cacheRead: 0.007,
      cacheWrite: 0,
    });
    const e = evaluateIdleRewind(200_000, 194_000, cheap, false);
    near(e.expectedSavings, 0.031754);
    assert.equal(e.fire, true);
    // The whole point: pi's $0.05 floor did not fire here.
    assert.ok(e.expectedSavings < 0.05);
    // The floor is not a dollar amount at 20k either way: this loses money.
    const small = evaluateIdleRewind(20_000, 14_000, cheap, false);
    assert.equal(small.fire, false);
    assert.ok(small.expectedSavings < 0);
  });

  it("a large context pays", () => {
    const e = evaluateIdleRewind(200_000, 194_000, opus, true);
    near(e.missAvoided, (5 * (200_000 - 7_200)) / 1e6);
    assert.equal(e.fire, true);
  });

  it("uses input when the model has no cache-write price", () => {
    const noWrite = linear({ ...OPUS, cacheWrite: 0 });
    const e = evaluateIdleRewind(200_000, 194_000, noWrite, false);
    near(e.missAvoided, (4 * (200_000 - 7_200)) / 1e6);
    near(
      e.rewindCost,
      (0.2 * 200_000 + 20 * 300) / 1e6 +
        (0.2 * 200_000 + 20 * 1_500) / 1e6 +
        (0.2 * 6_000 + 4 * 2_000 + 20 * 200) / 1e6,
    );
    assert.equal(e.fire, true);
  });

  it("economics unavailable never fires: free model, no prompt", () => {
    const free = evaluateIdleRewind(
      200_000,
      194_000,
      linear({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      false,
    );
    assert.equal(free.economicsAvailable, false);
    assert.equal(free.fire, false);
    const empty = evaluateIdleRewind(0, 0, opus, true);
    assert.equal(empty.economicsAvailable, false);
    assert.equal(empty.fire, false);
  });

  it("savings past the prompt keep the summary, never a negative miss", () => {
    const e = evaluateIdleRewind(10_000, 50_000, opus, true);
    assert.equal(e.afterTokens, 1_200);
    const tiny = evaluateIdleRewind(1_000, 900, opus, true);
    assert.equal(tiny.afterTokens, 1_000);
    assert.equal(tiny.missAvoided, 0);
    assert.equal(tiny.fire, false);
  });
});
describe("is the cache warm when the timer fires (#181)", () => {
  it("an unknown fact never reads as cold", () => {
    // No lifetime known: nothing to decide from, the warm price stands.
    assert.equal(isIdleCacheWarm(30, {}), true);
    assert.equal(isIdleCacheWarm(45, { cacheWarming: "idle" }), true);
    // A known lifetime and an UNKNOWN mode (pi without getSettings): still a
    // cache read at 30m.
    assert.equal(isIdleCacheWarm(30, { ttlMs: 5 * 60_000 }), true);
    assert.equal(isIdleCacheWarm(45, { replayable: false }), true);
    assert.equal(isIdleCacheWarm(600, { cacheWarming: "off" }), true);
  });

  it("pi's warming off, or a request pi cannot replay, leaves only the request's own entry", () => {
    const shortMs = 5 * 60_000;
    assert.equal(
      isIdleCacheWarm(30, { cacheWarming: "off", ttlMs: shortMs }),
      false,
    );
    assert.equal(
      isIdleCacheWarm(30, { cacheWarming: "streaming", ttlMs: shortMs }),
      false,
    );
    // Anthropic with thinking on and no compat.forceAdaptiveThinking: pi-ai's
    // isCacheWarmingReplayable refuses, so no refresh is ever sent.
    assert.equal(
      isIdleCacheWarm(30, { replayable: false, ttlMs: shortMs }),
      false,
    );
    // A long retention outlives the wait on its own: still a cache read.
    assert.equal(
      isIdleCacheWarm(30, { cacheWarming: "off", ttlMs: 60 * 60_000 }),
      true,
    );
  });

  it("the last refresh it sends outlives the 30m horizon by one lifetime", () => {
    // Anthropic's short retention: 5 minutes, warming on.
    const ttlMs = 5 * 60_000;
    assert.equal(isIdleCacheWarm(34, { cacheWarming: "idle", ttlMs }), true);
    assert.equal(isIdleCacheWarm(35, { cacheWarming: "idle", ttlMs }), true);
    assert.equal(isIdleCacheWarm(36, { cacheWarming: "idle", ttlMs }), false);
    assert.equal(isIdleCacheWarm(31, { cacheWarming: "idle", ttlMs }), true);
  });

  it("pi's own warming stopping for its $0.05 means cold too", () => {
    // claude-haiku-4-5 at 84k with thinking OFF: the request is replayable and
    // the mode is idle, but pi's own evaluateCacheWarming gives $0.0061 <
    // $0.05, so pi stops refreshing and the entry dies with the reply.
    const ttlMs = 5 * 60_000;
    assert.equal(
      isIdleCacheWarm(30, {
        cacheWarming: "idle",
        replayable: true,
        piWarms: false,
        ttlMs,
      }),
      false,
    );
    assert.equal(
      isIdleCacheWarm(30, {
        cacheWarming: "idle",
        replayable: true,
        piWarms: true,
        ttlMs,
      }),
      true,
    );
  });

  it("a cold idle turn is priced as the cache write it really is", () => {
    // claude-haiku-4-5, $/M: input 1, output 5, cache read 0.1, cache write 1.25.
    const HAIKU = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
    const haiku: IdleRewindPrice = (t) =>
      ((t.input ?? 0) * HAIKU.input +
        (t.output ?? 0) * HAIKU.output +
        (t.cacheRead ?? 0) * HAIKU.cacheRead +
        (t.cacheWrite ?? 0) * HAIKU.cacheWrite) /
      1_000_000;
    // Pier's chat of 2026-12-24 22:27Z: 84,225 tokens, 11,375 left after the
    // rewind; the wake's first turn really cost a full cache write, $0.1053.
    const warm = evaluateIdleRewind(84_225, 72_850, haiku, true, true);
    const cold = evaluateIdleRewind(84_225, 72_850, haiku, true, false);
    assert.equal(warm.fire, true);
    assert.ok(Math.abs(warm.rewindCost - 0.0305) < 0.0005);
    // The idle turn is the write, not the read, and nothing else moves.
    assert.ok(
      Math.abs(
        cold.rewindCost -
          warm.rewindCost -
          (1.25 * 84_225 - 0.1 * 84_225) / 1e6,
      ) < 1e-9,
    );
    assert.ok(Math.abs(cold.rewindCost - 0.1273) < 0.0005);
    assert.equal(cold.fire, false);
    assert.equal(cold.missAvoided, warm.missAvoided);
    assert.equal(cold.warmAtFire, false);
    assert.equal(warm.warmAtFire, true);
  });
});
