/**
 * Tests for the post-rewind cache-miss math and note (#158). The note is
 * user-facing: byte-exact.
 */

import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRewindCacheMissText,
  CACHE_MISS_NOISE_FLOOR_TOKENS,
  computeRewindCacheMiss,
  formatTokenCount,
  REWIND_CACHE_NOTE_TYPE,
  type RewindCacheMiss,
  rewindCacheMissWorthShowing,
} from "./rewind-cache.ts";

/** The turn after a real rewind (session 01a25e38, Opus 5.5, 2026-12-10). */
const OPUS_AFTER_REWIND = {
  input: 4,
  cacheRead: 2669,
  cacheWrite: 26256,
  cost: { input: 0.000016, cacheRead: 0.0005338, cacheWrite: 0.13128 },
};

describe("post-rewind cache miss (#158)", () => {
  it("custom type and floor", () => {
    assert.equal(REWIND_CACHE_NOTE_TYPE, "navigate-tree-rewind-cache-miss");
    assert.equal(CACHE_MISS_NOISE_FLOOR_TOKENS, 1024);
  });

  it("counts the kept part the turn wrote instead of reading", () => {
    const miss = computeRewindCacheMiss(OPUS_AFTER_REWIND, 600, {
      reportedCache: true,
      idleMs: 9_000,
    });
    assert.ok(miss);
    assert.equal(miss.promptTokens, 28_929);
    assert.equal(miss.newTokens, 600);
    assert.equal(miss.missedTokens, 28_929 - 600 - 2669);
    // Paid at the write rate (~$5/M), saved the read rate ($0.20/M).
    assert.ok(
      Math.abs(miss.missedCost - 25_660 * (0.131296 / 26_260 - 0.0000002)) <
        1e-9,
    );
    assert.equal(
      buildRewindCacheMissText(miss),
      "navigate_tree: cache miss on the turn after the rewind: 26k kept tokens re-billed (~$0.12)",
    );
    assert.equal(rewindCacheMissWorthShowing(miss), true);
  });

  it("nothing at or below pi's noise floor", () => {
    const usage = { input: 0, cacheRead: 20_000, cacheWrite: 1_524 };
    assert.equal(
      computeRewindCacheMiss(usage, 500, { reportedCache: true, idleMs: 0 }),
      undefined,
    );
    const above = computeRewindCacheMiss(usage, 499, {
      reportedCache: true,
      idleMs: 0,
    });
    assert.equal(above?.missedTokens, 1025);
  });

  it("a hit (the new part written, the kept part read) is no miss", () => {
    assert.equal(
      computeRewindCacheMiss(
        { input: 2, cacheRead: 26_000, cacheWrite: 2_000 },
        2_100,
        { reportedCache: true, idleMs: 0 },
      ),
      undefined,
    );
  });

  it("no cache activity counts only after the summary request reported some", () => {
    const usage = { input: 30_000, cacheRead: 0, cacheWrite: 0 };
    assert.equal(
      computeRewindCacheMiss(usage, 1_000, { reportedCache: false, idleMs: 0 }),
      undefined,
    );
    const miss = computeRewindCacheMiss(
      { ...usage, cost: { input: 0.06 } },
      1_000,
      { reportedCache: true, readPricePerToken: 0.0000002, idleMs: 0 },
    );
    assert.equal(miss?.missedTokens, 29_000);
    assert.ok(miss && Math.abs(miss.missedCost - 29_000 * 0.0000018) < 1e-9);
  });

  it("an empty or malformed usage counts nothing", () => {
    assert.equal(
      computeRewindCacheMiss({}, 0, { reportedCache: true, idleMs: 0 }),
      undefined,
    );
    assert.equal(
      computeRewindCacheMiss(
        { input: Number.NaN, cacheRead: -0, cacheWrite: 0 },
        0,
        { reportedCache: true, idleMs: 0 },
      ),
      undefined,
    );
  });

  it("the note drops a cost under a cent and names an idle gap past the TTL", () => {
    const base: RewindCacheMiss = {
      promptTokens: 0,
      newTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      missedTokens: 3_450,
      missedCost: 0.004,
      idleMs: 0,
    };
    assert.equal(
      buildRewindCacheMissText(base),
      "navigate_tree: cache miss on the turn after the rewind: 3.5k kept tokens re-billed",
    );
    assert.equal(
      buildRewindCacheMissText({ ...base, idleMs: 12.4 * 60_000 }),
      "navigate_tree: cache miss on the turn after the rewind after 12m idle: 3.5k kept tokens re-billed",
    );
    assert.equal(
      buildRewindCacheMissText({ ...base, idleMs: 5 * 60_000 - 1 }),
      buildRewindCacheMissText(base),
    );
  });

  it("shown from pi's thresholds: 20k tokens or $0.10", () => {
    const miss = (
      missedTokens: number,
      missedCost: number,
    ): RewindCacheMiss => ({
      promptTokens: 0,
      newTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      missedTokens,
      missedCost,
      idleMs: 0,
    });
    assert.equal(rewindCacheMissWorthShowing(miss(20_000, 0)), true);
    assert.equal(rewindCacheMissWorthShowing(miss(19_999, 0.1)), true);
    assert.equal(rewindCacheMissWorthShowing(miss(19_999, 0.099)), false);
  });

  it("formatTokenCount matches pi's footer", () => {
    assert.equal(formatTokenCount(950), "950");
    assert.equal(formatTokenCount(2669), "2.7k");
    assert.equal(formatTokenCount(25_660), "26k");
    assert.equal(formatTokenCount(1_234_567), "1.2M");
    assert.equal(formatTokenCount(12_345_678), "12M");
  });
});
