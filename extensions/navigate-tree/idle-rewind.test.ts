/**
 * Tests for the idle-rewind copy builders (#153). Byte-exact: the strings
 * are model-facing (the message, the done line) or user-facing (the note,
 * the warning).
 */

import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildIdleRewindNoteText,
  buildIdleRewindText,
  buildIdleRewindWarning,
  formatIdleMinutes,
  IDLE_REWIND_CUSTOM_TYPE,
  IDLE_REWIND_DONE_TEXT,
  IDLE_REWIND_NOTE_TYPE,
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

  it("the shared ask, used by the context hint too", () => {
    assert.equal(
      PERSIST_THEN_REWIND,
      "Persist what matters to files now, then rewind to the oldest appropriate anchor.",
    );
    assert.equal(
      buildRewindHintText(95.2, 1_000_000, "TABLE"),
      "[navigate_tree hint] Context is at 95.2% of 1.0M. Persist what matters to files now, then rewind to the oldest appropriate anchor.\nTABLE",
    );
  });

  it("formats minutes", () => {
    assert.equal(formatIdleMinutes(30), "30m");
    assert.equal(formatIdleMinutes(2.25), "2.3m");
    assert.equal(formatIdleMinutes(1), "1m");
    assert.equal(formatIdleMinutes(0.5), "30s");
    assert.equal(formatIdleMinutes(0.001), "1s");
  });

  it("the idle message", () => {
    assert.equal(
      buildIdleRewindText(30, "TABLE"),
      "[navigate_tree idle] No activity for 30m and no background work is pending, so the next turn will be the user's, after the prompt cache expires. Persist what matters to files now, then rewind to the oldest appropriate anchor.\nTABLE",
    );
  });

  it("the note, with a cost from a cent up", () => {
    const base =
      "navigate_tree: rewinding after 30m idle to avoid a cache miss on your next reply";
    assert.equal(buildIdleRewindNoteText(30), base);
    assert.equal(buildIdleRewindNoteText(30, 0.009), base);
    assert.equal(buildIdleRewindNoteText(30, Number.NaN), base);
    assert.equal(buildIdleRewindNoteText(30, 0.01), `${base} (~$0.01)`);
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
