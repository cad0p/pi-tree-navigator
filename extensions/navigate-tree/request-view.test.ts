import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type ProjectedEntry,
  planRequest,
  type RequestEdits,
  requestView,
} from "./request-view.ts";

const system = (text: string, timestamp: number) =>
  ({ role: "system", content: text, timestamp }) as AgentMessage;
const user = (text: string, timestamp: number) =>
  ({ role: "user", content: text, timestamp }) as AgentMessage;
const custom = (text: string, timestamp: number, customType = "note") =>
  ({
    role: "custom",
    customType,
    content: text,
    display: true,
    timestamp,
  }) as AgentMessage;
const reply = (tokens: number, timestamp: number, stopReason = "stop") =>
  ({
    role: "assistant",
    content: [{ type: "text", text: "reply" }],
    stopReason,
    timestamp,
    usage: {
      input: tokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: tokens,
    },
  }) as unknown as AgentMessage;
const result = (toolCallId: string, timestamp: number) =>
  ({
    role: "toolResult",
    toolCallId,
    toolName: "navigate_tree",
    content: [{ type: "text", text: "Summarization aborted." }],
    isError: false,
    timestamp,
  }) as AgentMessage;

/** Entries `e0`, `e1`, …: one per message, or a `context_edit` of a target. */
const entriesOf = (list: ReadonlyArray<AgentMessage | { edits: string }>) =>
  list.map((item, i): ProjectedEntry => {
    const edit = "edits" in item;
    return {
      sourceEntry: (edit
        ? { type: "context_edit", id: `e${i}`, targetId: item.edits }
        : { type: "message", id: `e${i}` }) as never,
      messages: edit ? [] : [item],
    };
  });

function view(
  list: ReadonlyArray<AgentMessage | { edits: string }>,
  edits: RequestEdits = {},
  change: (messages: AgentMessage[]) => AgentMessage[] = (m) => m,
) {
  const entries = entriesOf(list);
  // pi hands the handler copies.
  const given = change(structuredClone(entries.flatMap((e) => e.messages)));
  const before = structuredClone(given);
  const out = requestView(given, planRequest(entries, edits));
  assert.deepEqual(given, before, "the given list is never mutated");
  return { given, out };
}
const usages = (messages: readonly AgentMessage[] | undefined) =>
  messages?.flatMap((m) => (m.role === "assistant" ? m.usage.totalTokens : []));

describe("requestView (#122)", () => {
  it("returns nothing when there is nothing to change", () => {
    const { out } = view([
      system("prompt", 1),
      user("u1", 2),
      reply(10, 3),
      system("update", 4),
      user("u2", 5),
    ]);
    assert.equal(out, undefined);
  });

  it("moves the prompt ahead of what was written at session start, and only it", () => {
    const { given, out } = view([
      custom("session name", 1),
      custom("notes", 2),
      system("prompt", 3),
      user("u1", 4),
      system("update", 5),
    ]);
    assert.ok(out);
    assert.deepEqual(
      out,
      [2, 0, 1, 3, 4].map((i) => given[i]),
    );
  });

  it("a request without a system message has nothing to move", () => {
    assert.equal(view([custom("notes", 1), user("u1", 2)]).out, undefined);
  });

  it("a pending rewind ends the conversation at its instruction and keeps prompt updates", () => {
    const { given, out } = view(
      [
        system("prompt", 1),
        user("u1", 2),
        custom("instruction", 3),
        user("steer", 4),
        system("update", 5),
        reply(10, 6),
      ],
      { instructionEntryId: "e2" },
    );
    assert.deepEqual(
      out,
      [0, 1, 2, 4].map((i) => given[i]),
    );
  });

  it("an instruction another extension took out is asked again, last", () => {
    const { given, out } = view(
      [
        system("prompt", 1),
        custom("instruction", 2),
        user("steer", 3),
        system("update", 4),
      ],
      { instructionEntryId: "e1" },
      (messages) => messages.filter((m) => m.role !== "custom"),
    );
    assert.deepEqual(out, [given[0], given[2], custom("instruction", 2)]);
  });

  it("another extension's message of the same moment is not taken for a late one", () => {
    const { given, out } = view(
      [
        system("prompt", 1),
        custom("instruction", 2),
        custom("late", 3, "hint"),
      ],
      { instructionEntryId: "e1" },
      ([prompt, ...rest]) => [prompt, custom("added", 3), ...rest],
    );
    assert.deepEqual(out, given.slice(0, 3));
  });

  it("a message another extension adds behind the instruction does not go out, a prompt update does", () => {
    const { given, out } = view(
      [system("prompt", 1), custom("instruction", 2), system("update", 3)],
      { instructionEntryId: "e1" },
      (messages) => [...messages, user("added", 9)],
    );
    assert.deepEqual(out, given.slice(0, 3));
  });

  it("a late message is dropped though another of its moment stands before it", () => {
    const { given, out } = view(
      [system("prompt", 1), custom("instruction", 2), user("late", 3)],
      { instructionEntryId: "e1" },
      ([prompt, ...rest]) => [prompt, user("added", 3), ...rest],
    );
    assert.deepEqual(out, given.slice(0, 3));
  });

  it("the size goes on the planner's reply though another of its moment stands before it", () => {
    const planner = { ...reply(20, 2), responseId: "r1" } as AgentMessage;
    const { out } = view(
      [system("prompt", 1), planner],
      { usage: { tokens: 7, entryId: "e1" } },
      ([prompt, ...rest]) => [prompt, reply(5, 2), ...rest],
    );
    assert.deepEqual(usages(out), [5, 7]);
  });

  it("a failed rewind's result is an error, with the text the request has", () => {
    const { given, out } = view(
      [system("prompt", 1), result("a", 2), result("b", 2)],
      { failedResultIds: ["e2", "gone"] },
    );
    assert.deepEqual(out, [given[0], given[1], { ...given[2], isError: true }]);
  });

  it("only the replies between an edit's target and the edit lose their usage (#101)", () => {
    const { out } = view([
      system("prompt", 1),
      reply(10, 2),
      result("a", 3),
      reply(20, 4),
      { edits: "e2" },
      reply(30, 5),
    ]);
    assert.deepEqual(usages(out), [10, 0, 30]);
  });

  it("messages of one moment are told apart by their count", () => {
    const { out } = view([
      reply(10, 1),
      result("a", 1),
      reply(20, 1),
      { edits: "e1" },
      reply(30, 1),
    ]);
    assert.deepEqual(usages(out), [10, 0, 30]);
  });

  it("finds its messages when another extension took others out or changed them", () => {
    const { out } = view(
      [
        system("prompt", 1),
        user("u1", 2),
        reply(10, 3),
        result("a", 4),
        reply(20, 5),
        { edits: "e3" },
      ],
      { failedResultIds: ["e3"] },
      (messages) => [
        custom("added", 0),
        ...messages
          .filter((m) => m.role !== "user")
          .map((m) =>
            m.role === "toolResult" ? { ...m, content: [], details: 1 } : m,
          ),
      ],
    );
    assert.deepEqual(
      out?.map((m) => m.role),
      ["system", "custom", "assistant", "toolResult", "assistant"],
    );
    assert.deepEqual(usages(out), [10, 0]);
    assert.partialDeepStrictEqual(out?.[3], { isError: true, content: [] });
  });

  it("a forced rewind's size goes on the planner's reply, else on the newest that counts (#107)", () => {
    const list = [
      system("prompt", 1),
      reply(10, 2),
      reply(20, 3),
      custom("instruction", 4),
      reply(30, 5, "error"),
    ];
    const sized = (entryId: string, instructionEntryId?: string) =>
      usages(
        view(list, { usage: { tokens: 7, entryId }, instructionEntryId }).out,
      );
    assert.deepEqual(sized("e1"), [7, 20, 30]);
    // pi ignores the usage of a failed reply.
    assert.deepEqual(sized("e4"), [10, 7, 30]);
    assert.deepEqual(sized("e4", "e3"), [10, 7]);
  });
});
