/** The rows of a chat's tree against pi's own /tree, on the same sessions. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  initTheme,
  SessionManager,
  TreeSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import {
  TREE_FILTERS,
  type TreeFilter,
  type TreeRow,
  treeView,
} from "./tree.ts";

const WIDTH = 2_000;
const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The same numbers in every run (mulberry32). */
function dice(seed: number) {
  let state = seed;
  return (sides: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % sides;
  };
}

function session(seed: number, length: number): SessionManager {
  const roll = dice(seed);
  const sm = SessionManager.inMemory();
  const ids: string[] = [];
  const reply = (content: unknown[], stopReason: string, more = {}) =>
    sm.appendMessage({
      role: "assistant",
      content,
      stopReason,
      api: "x",
      provider: "p",
      model: "m",
      usage,
      timestamp: 1,
      ...more,
    } as never);
  for (let i = 0; i < length; i++) {
    const make = [
      () =>
        sm.appendMessage({
          role: "user",
          content: `q${i}\nmore`,
          timestamp: 1,
        }),
      () =>
        reply(
          [{ type: "text", text: `a${i} ${"x".repeat(roll(400))}` }],
          "stop",
        ),
      () => {
        const id = `call${i}`;
        const [name, args] = [
          ["read", { path: "/a/b.ts" }],
          ["bash", { command: `echo ${"y".repeat(roll(90))}` }],
          ["navigate_tree", { action: "anchor", name: "work" }],
        ][roll(3)] as [string, Record<string, unknown>];
        ids.push(
          reply([{ type: "toolCall", id, name, arguments: args }], "toolUse"),
        );
        return sm.appendMessage({
          role: "toolResult",
          toolCallId: id,
          toolName: name,
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 1,
        });
      },
      () => reply([], "aborted"),
      () => reply([], "error", { errorMessage: "no answer" }),
      () => sm.appendCustomEntry("note", { i }),
      () => sm.appendCustomMessageEntry("ping", `hello ${i}`, true),
      () => sm.appendModelChange("p", `m${i}`),
      () => sm.appendCompaction("short", ids.at(-1) ?? null, 12_345),
      () => sm.appendLabelChange(ids[roll(ids.length)] as string, `L${i}`),
      () => sm.branchWithSummary(ids[roll(ids.length)] as string, `left ${i}`),
      () => {
        sm.branch(ids[roll(ids.length)] as string);
        return undefined;
      },
    ];
    const id = make[ids.length === 0 ? 0 : roll(make.length)]?.();
    if (id !== undefined) ids.push(id);
  }
  return sm;
}

const LEAD = {
  user: "user: ",
  assistant: "assistant: ",
  error: "assistant: ",
  summary: "[branch summary]: ",
  other: "",
};

/** A row as the terminal prints it. */
const printed = (row: TreeRow, here: string | null) =>
  [
    row.id === here ? "› " : "  ",
    ...[...row.lines].map((line) =>
      line === "├" || line === "└" ? `${line}─ ` : `${line}  `,
    ),
    row.on ? "• " : "",
    row.label ? `[${row.label}] ` : "",
    LEAD[row.kind],
    row.text,
  ]
    .join("")
    .trimEnd();

function terminal(sm: SessionManager, filter: TreeFilter, search: string) {
  const selector = new TreeSelectorComponent(
    sm.getTree(),
    sm.getLeafId(),
    20_000,
    () => {},
    () => {},
    undefined,
    undefined,
    filter,
  );
  for (const key of search) selector.handleInput(key);
  return selector
    .getTreeList()
    .render(WIDTH)
    .slice(0, -1)
    .map((line) => stripVTControlCharacters(line).replace(/⊟/g, "─").trimEnd());
}

describe("the rows of the tree", () => {
  initTheme("dark");

  for (const filter of TREE_FILTERS) {
    it(`are pi's with the filter ${filter}`, () => {
      for (let seed = 1; seed <= 60; seed++) {
        const sm = session(seed, 5 + seed);
        const { rows, here } = treeView(sm, filter, "", () => undefined);
        if (rows.length === 0) continue;
        assert.deepEqual(
          // pi's cursor takes the last row when no row is on the way there.
          rows.map((row) => printed(row, here ?? rows.at(-1)?.id ?? null)),
          terminal(sm, filter, ""),
          `seed ${seed}`,
        );
      }
    });
  }

  it("are pi's for a search", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const sm = session(seed, 60);
      for (const search of ["user", "q1 more", "note", "read"]) {
        const { rows } = treeView(sm, "default", search, () => undefined);
        if (rows.length === 0) continue;
        assert.deepEqual(
          rows.map((row) => printed(row, null).slice(2)),
          terminal(sm, "default", search).map((line) => line.slice(2)),
          `seed ${seed}, ${search}`,
        );
      }
    }
  });
});
