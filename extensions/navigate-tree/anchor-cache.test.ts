/**
 * Tests for the anchor cache marker (#159): where the marker goes in an
 * Anthropic Messages payload, which marker it replaces, and when it is
 * skipped.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ANTHROPIC_MAX_CACHE_MARKERS,
  anchorBlockKey,
  anchorKeyAt,
  markAnchorInPayload,
  normalizeAnthropicToolCallId,
} from "./anchor-cache.ts";

const CC = { type: "ephemeral" };

/** A summary request as pi-ai's anthropic-messages builds it. */
function payload(opts: { oauth?: boolean; caching?: boolean } = {}) {
  const cc = opts.caching === false ? {} : { cache_control: { ...CC } };
  return {
    model: "claude-opus-5-5",
    max_tokens: 1000,
    tools: [
      { name: "read", input_schema: {} },
      { name: "codemode", input_schema: {}, ...cc },
    ],
    system: [
      ...(opts.oauth === false
        ? []
        : [
            {
              type: "text",
              text: "You are Claude Code, Anthropic's official CLI for Claude.",
              ...cc,
            },
          ]),
      { type: "text", text: "system prompt", ...cc },
    ],
    messages: [
      { role: "user", content: "first prompt" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t", signature: "s" },
          { type: "tool_use", id: "toolu_anchor", name: "codemode", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_anchor",
            content: "[anchor 'a'] set",
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "collapsed work" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "summary instruction", ...cc }],
      },
    ],
  };
}

const markers = (p: unknown) =>
  (JSON.stringify(p).match(/cache_control/g) ?? []).length;

describe("anchor cache marker (#159)", () => {
  it("the limit is Anthropic's 4", () => {
    assert.equal(ANTHROPIC_MAX_CACHE_MARKERS, 4);
  });

  it("normalises tool call ids like pi-ai's anthropic-messages", () => {
    assert.equal(normalizeAnthropicToolCallId("toolu_01Ab-c"), "toolu_01Ab-c");
    assert.equal(normalizeAnthropicToolCallId("call:1|x"), "call_1_x");
    assert.equal(normalizeAnthropicToolCallId("x".repeat(70)).length, 64);
  });

  describe("anchorBlockKey", () => {
    it("a tool result keys on its normalised id", () => {
      assert.deepEqual(
        anchorBlockKey({
          type: "message",
          message: { role: "toolResult", toolCallId: "call:1" },
        }),
        { kind: "toolResult", toolUseId: "call_1" },
      );
    });
    it("a user or assistant message keys on its last text", () => {
      assert.deepEqual(
        anchorBlockKey({
          type: "message",
          message: { role: "user", content: "hi" },
        }),
        {
          kind: "text",
          text: "hi",
          match: "exact",
        },
      );
      assert.deepEqual(
        anchorBlockKey({
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "a" },
              { type: "text", text: "b" },
            ],
          },
        }),
        { kind: "text", text: "b", match: "exact" },
      );
    });
    it("a summary keys on its text, contained (pi wraps it)", () => {
      assert.deepEqual(
        anchorBlockKey({ type: "branch_summary", summary: "## Goal" }),
        {
          kind: "text",
          text: "## Goal",
          match: "contains",
        },
      );
    });
    it("a custom message keys on its content", () => {
      assert.deepEqual(
        anchorBlockKey({ type: "custom_message", content: "note" }),
        {
          kind: "text",
          text: "note",
          match: "exact",
        },
      );
    });
    it("nothing to mark: undefined", () => {
      assert.equal(
        anchorBlockKey({
          type: "message",
          message: { role: "assistant", content: [{ type: "thinking" }] },
        }),
        undefined,
      );
      assert.equal(
        anchorBlockKey({
          type: "message",
          message: { role: "toolResult", toolCallId: "" },
        }),
        undefined,
      );
      assert.equal(anchorBlockKey({ type: "label" }), undefined);
    });
    it("a reply with calls keys on its last call (#175)", () => {
      const content = [
        { type: "text", text: "a" },
        { type: "toolCall", id: "call:1" },
        { type: "toolCall", id: "call:2" },
      ];
      assert.deepEqual(
        anchorBlockKey({
          type: "message",
          message: { role: "assistant", content },
        }),
        { kind: "toolUse", toolUseId: "call_2" },
      );
      for (const stopReason of ["error", "aborted"]) {
        assert.equal(
          anchorBlockKey({
            type: "message",
            message: { role: "assistant", content, stopReason },
          }),
          undefined,
        );
      }
    });
  });

  describe("anchorKeyAt (#175)", () => {
    const sent = (id: string, role: string, content: unknown) => {
      const message = { role, content };
      return {
        sourceEntry: { id, type: "message", message },
        messages: [message],
      };
    };
    const unseen = (id: string) => ({
      sourceEntry: { id, type: "custom" },
      messages: [],
    });

    it("walks back from entries without a block to the last one with it", () => {
      const entries = [
        sent("u1", "user", "first prompt"),
        sent("empty", "user", [{ type: "text", text: " " }]),
        sent("system", "system", "prompt"),
        unseen("c1"),
        sent("a1", "assistant", [{ type: "text", text: "a" }]),
      ];
      assert.deepEqual(anchorKeyAt(entries, "c1"), {
        kind: "text",
        text: "first prompt",
        match: "exact",
      });
      assert.equal(anchorKeyAt(entries.slice(1), "c1"), undefined);
      assert.equal(anchorKeyAt(entries, "elsewhere"), undefined);
    });

    it("the same text behind the branch point doesn't take the marker", () => {
      const key = anchorKeyAt(
        [
          sent("u1", "user", "go on"),
          unseen("c1"),
          sent("a1", "assistant", [{ type: "text", text: "a" }]),
          sent("u2", "user", "go on"),
        ],
        "c1",
      );
      assert.ok(key);
      const p = payload();
      p.messages[0].content = "go on";
      p.messages[3] = { role: "user", content: "go on" };
      const r = markAnchorInPayload(p, key);
      assert.ok(r.placed);
      assert.equal(r.messageIndex, 0);
    });
  });

  describe("markAnchorInPayload", () => {
    it("subscription (4 markers): moves the identity line's marker to the anchor", () => {
      const p = payload();
      const before = JSON.stringify(p);
      const r = markAnchorInPayload(p, {
        kind: "toolResult",
        toolUseId: "toolu_anchor",
      });
      assert.equal(JSON.stringify(p), before, "the input is not mutated");
      assert.ok(r.placed);
      assert.equal(r.freed, "identity");
      assert.equal(r.messageIndex, 2);
      const out = r.payload as ReturnType<typeof payload>;
      assert.equal("cache_control" in out.system[0], false);
      assert.deepEqual(
        (out.system[1] as { cache_control?: unknown }).cache_control,
        CC,
      );
      assert.deepEqual(
        (out.messages[2].content as Array<{ cache_control?: unknown }>)[0]
          .cache_control,
        CC,
      );
      assert.equal(markers(out), 4);
    });

    it("API key (3 markers): adds the fourth, frees nothing", () => {
      const r = markAnchorInPayload(payload({ oauth: false }), {
        kind: "toolResult",
        toolUseId: "toolu_anchor",
      });
      assert.ok(r.placed);
      assert.equal(r.freed, "none");
      assert.equal(markers(r.payload), 4);
    });

    it("copies the marker's ttl", () => {
      const p = payload({ oauth: false });
      p.messages[4].content = [
        {
          type: "text",
          text: "summary instruction",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ] as never;
      const r = markAnchorInPayload(p, {
        kind: "toolResult",
        toolUseId: "toolu_anchor",
      });
      assert.ok(r.placed);
      assert.deepEqual(
        (
          (r.payload as ReturnType<typeof payload>).messages[2]
            .content as Array<{ cache_control?: unknown }>
        )[0].cache_control,
        { type: "ephemeral", ttl: "1h" },
      );
    });

    it("a string message becomes one text block with the marker", () => {
      const r = markAnchorInPayload(payload(), {
        kind: "text",
        text: "first prompt",
        match: "exact",
      });
      assert.ok(r.placed);
      assert.deepEqual(
        (r.payload as ReturnType<typeof payload>).messages[0].content,
        [{ type: "text", text: "first prompt", cache_control: CC }],
      );
    });

    it("an assistant text block takes the marker", () => {
      const r = markAnchorInPayload(payload(), {
        kind: "text",
        text: "collapsed work",
        match: "exact",
      });
      assert.ok(r.placed);
      assert.equal(r.messageIndex, 3);
    });

    it("a tool call block takes the marker", () => {
      const r = markAnchorInPayload(payload(), {
        kind: "toolUse",
        toolUseId: "toolu_anchor",
      });
      assert.ok(r.placed);
      assert.equal(r.messageIndex, 1);
    });

    it("contains-match finds a wrapped summary", () => {
      const p = payload();
      p.messages[0].content =
        "The following is a summary:\n<summary>\n## Goal\n</summary>";
      const r = markAnchorInPayload(p, {
        kind: "text",
        text: "## Goal",
        match: "contains",
      });
      assert.ok(r.placed);
      assert.equal(r.messageIndex, 0);
    });

    it("never marks the last message (the summary instruction)", () => {
      const r = markAnchorInPayload(payload(), {
        kind: "text",
        text: "summary instruction",
        match: "exact",
      });
      assert.deepEqual(r, { placed: false, reason: "no-match" });
    });

    it("no match: skipped", () => {
      const r = markAnchorInPayload(payload(), {
        kind: "toolResult",
        toolUseId: "toolu_other",
      });
      assert.deepEqual(r, { placed: false, reason: "no-match" });
    });

    it("caching off (no marker anywhere): skipped", () => {
      const r = markAnchorInPayload(payload({ caching: false }), {
        kind: "toolResult",
        toolUseId: "toolu_anchor",
      });
      assert.deepEqual(r, { placed: false, reason: "caching-off" });
    });

    it("4 markers and no identity line to free: skipped, never a fifth", () => {
      const p = payload({ oauth: false });
      (
        p.messages[3].content as Array<Record<string, unknown>>
      )[0].cache_control = { ...CC };
      const r = markAnchorInPayload(p, {
        kind: "toolResult",
        toolUseId: "toolu_anchor",
      });
      assert.deepEqual(r, { placed: false, reason: "no-free-slot" });
    });

    it("an already-marked block: left alone", () => {
      const p = payload({ oauth: false });
      (
        p.messages[2].content as Array<Record<string, unknown>>
      )[0].cache_control = { ...CC };
      const r = markAnchorInPayload(p, {
        kind: "toolResult",
        toolUseId: "toolu_anchor",
      });
      assert.deepEqual(r, { placed: false, reason: "already-marked" });
    });

    it("not an Anthropic Messages payload: skipped", () => {
      assert.deepEqual(
        markAnchorInPayload(undefined, { kind: "toolResult", toolUseId: "x" }),
        {
          placed: false,
          reason: "not-anthropic",
        },
      );
      assert.deepEqual(
        markAnchorInPayload(
          { model: "m", input: [] },
          { kind: "toolResult", toolUseId: "x" },
        ),
        {
          placed: false,
          reason: "not-anthropic",
        },
      );
      assert.deepEqual(
        markAnchorInPayload(
          { model: "m", system: 3, messages: [] },
          { kind: "toolResult", toolUseId: "x" },
        ),
        { placed: false, reason: "not-anthropic" },
      );
    });
  });
});
