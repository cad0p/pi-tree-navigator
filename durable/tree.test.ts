/** Going to another point of the tree, in a real pi-durable harness. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Message } from "@earendil-works/pi-ai";
import {
  type Conversation,
  createRegistry,
  Harness,
  type Storage,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "../node_modules/@earendil-works/pi-ai/dist/providers/faux.js";
import type { Chat } from "./chat.ts";
import { createTree } from "./extension.ts";
import type { HarnessHost } from "./harness.ts";
import type { Line } from "./lines.ts";
import { bindCore } from "./pi.ts";

const context = BACKGROUND_CONTEXT;
const { signal } = new AbortController();

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** Keeps its data when a harness closes, as a file does over a restart. */
function kept(storage: Storage): Storage {
  return new Proxy(storage, {
    get(target, name) {
      if (name === "close") return async () => {};
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function open(
  storage: Storage = new MemoryStorage(),
  compaction: Record<string, unknown> = { enabled: false },
  more: { said?: HarnessHost["said"]; tool?: ToolRegistration } = {},
) {
  const agentDir = mkdtempSync(join(tmpdir(), "tree-"));
  cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
  const settings = () => ({ compaction });
  const faux = fauxProvider({
    models: [{ id: "m", contextWindow: 200_000, maxTokens: 1_000 }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const requests: Message[][] = [];
  const script = (...steps: FauxResponseStep[]) =>
    faux.appendResponses(
      steps.map((step) => (ctx, options, state, model) => {
        requests.push(structuredClone(ctx.messages) as Message[]);
        return typeof step === "function"
          ? step(ctx, options, state, model)
          : step;
      }),
    );
  const logs: string[] = [];
  let harness: Harness | undefined;
  const tree = createTree(
    {
      agentDir,
      settings,
      context,
      harness: () => harness,
      readEnv: () => undefined,
      notify: () => {},
      log: (text) => logs.push(text),
      said: more.said,
    },
    bindCore({ agentDir, settings }),
  );
  const registry = createRegistry();
  registry.install(tree.extension);
  if (more.tool) registry.install({ name: "script", tools: [more.tool] });
  harness = await Harness.open(
    storage,
    { models, registry, settings: settings() },
    context,
  );
  const close = async () => {
    await harness?.close(context);
    harness = undefined;
  };
  cleanups.push(close);
  const model = faux.getModel();
  const root = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const chat = (await tree.open(root.id as unknown as number)) as Chat;
  assert.ok(chat);
  return { root, chat, script, requests, logs, close };
}

async function say(root: Conversation, content: string) {
  const submission = await root.submit({ type: "input", content }, context);
  return await submission.wait(context);
}

const words = ({ content }: Message) =>
  typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");
const said = (messages: readonly Message[] = []) =>
  messages.filter(({ role }) => role !== "system").map(words);

type Opened = Awaited<ReturnType<typeof open>>;

/** Questions q<from>..q<to>, each with its answer. */
async function talk({ root, script }: Opened, from: number, to: number) {
  for (let i = from; i <= to; i++) {
    script(fauxAssistantMessage(`a${i}`));
    await say(root, `q${i}`);
  }
}

/** What the model reads next, by the mirror and by pi-durable alone. */
async function asks(opened: Opened, question: string) {
  opened.script(fauxAssistantMessage(`to ${question}`));
  await say(opened.root, question);
  const request = said(opened.requests.at(-1));
  const own = said((await opened.root.context(context)).messages as Message[]);
  assert.deepEqual(own.slice(0, -1), request);
  assert.deepEqual(opened.logs, []);
  return request;
}

async function rowOf(chat: Chat, text: string): Promise<string> {
  const { rows } = await chat.tree("no-tools", "");
  const row = rows.find((each) => each.text === text);
  assert.ok(row, `no row ${text}`);
  return row.id;
}

const go = async (chat: Chat, text: string, summarize = false) =>
  await chat.goTo(await rowOf(chat, text), { summarize, signal });

const pairs = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => [
    `q${from + i}`,
    `a${from + i}`,
  ]).flat();

async function linesOf(root: Conversation) {
  const { items } = await root.entries(
    { order: "ascending" },
    500,
    undefined,
    context,
  );
  return items.flatMap(
    ({ data }) => (data as { line?: Line } | undefined)?.line?.text ?? [],
  );
}

describe("a script's calls", () => {
  it("reads why a call was refused, and lists an anchor by what the person typed", async () => {
    const heard: string[] = [];
    const calls: Record<string, string>[] = [
      { action: "anchor", name: "here" },
      { action: "list" },
      {
        action: "rewind",
        rewindTo: "here",
        newLabel: "there",
        summaryFocus: "what the user asked, what is done, what is left",
      },
    ];
    const tool = {
      name: "script",
      description: "Calls navigate_tree as a code mode script does.",
      parameters: { type: "object", properties: {} },
      execute: async (_args: unknown, api: ToolExecutionApi) => {
        for (const args of calls) {
          const result = await api.executeTool("navigate_tree", args, context);
          const errors = result.diagnostics.filter(
            ({ severity }) => severity === "error",
          );
          heard.push(
            result.isError
              ? errors.map(({ message }) => message).join("\n")
              : JSON.stringify(result.structuredOutput),
          );
        }
        return { output: "done" };
      },
    } as unknown as ToolRegistration;
    const { root, script, logs } = await open(undefined, undefined, {
      said: () => "what I typed",
      tool,
    });
    script(
      fauxAssistantMessage(fauxToolCall("script", {}), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    );
    await say(root, "<sender>what I typed</sender>");
    assert.match(heard[1] ?? "", /after: “what I typed”/);
    assert.match(heard[2] ?? "", /rewind must be the only tool call/);
    assert.deepEqual(logs, []);
  });
});

describe("a person in the tree", () => {
  it("goes back to before a message, and to the branch it left", async () => {
    const storage = kept(new MemoryStorage());
    const opened = await open(storage);
    const { chat, root } = opened;
    await talk(opened, 1, 10);
    assert.deepEqual(await go(chat, "q3"), { kind: "moved", text: "q3" });
    assert.deepEqual(await asks(opened, "new"), [...pairs(1, 2), "new"]);
    assert.deepEqual(await linesOf(root), [
      'Went back to before "q3" · 16 messages left out',
    ]);

    assert.deepEqual(await go(chat, "a10"), { kind: "moved" });
    assert.deepEqual(await asks(opened, "more"), [...pairs(1, 10), "more"]);
    assert.equal(
      (await linesOf(root)).at(-1),
      'Went to another branch, at "a10" · 2 messages left out',
    );

    // Both branches are there after a restart, and the chat goes on in its own.
    await opened.close();
    const again = await open(storage);
    assert.deepEqual(await asks(again, "last"), [
      ...pairs(1, 10),
      "more",
      "to more",
      "last",
    ]);
    assert.deepEqual(await go(again.chat, "to new"), { kind: "moved" });
    assert.deepEqual(await asks(again, "side"), [
      ...pairs(1, 2),
      "new",
      "to new",
      "side",
    ]);
  });

  it("goes back to before the first message", async () => {
    const opened = await open();
    await talk(opened, 1, 2);
    assert.deepEqual(await go(opened.chat, "q1"), {
      kind: "moved",
      text: "q1",
    });
    assert.deepEqual(await asks(opened, "new"), ["new"]);
    await go(opened.chat, "a2");
    assert.deepEqual(await asks(opened, "more"), [...pairs(1, 2), "more"]);
  });

  it("writes nothing for the point it stands at", async () => {
    const opened = await open();
    await talk(opened, 1, 2);
    assert.deepEqual(await go(opened.chat, "a2"), { kind: "already" });
    assert.deepEqual(await linesOf(opened.root), []);
  });

  it("shows the rows as pi does, the agent's branch first", async () => {
    const opened = await open();
    await talk(opened, 1, 3);
    await go(opened.chat, "q2");
    await talk(opened, 4, 4);
    await opened.chat.setLabel(await rowOf(opened.chat, "a1"), "start");
    const { rows, here, stay } = await opened.chat.tree("no-tools", "");
    assert.deepEqual(
      rows
        .filter(({ text }) => text !== "[system]")
        .map(({ lines, text, on, label }) => [
          lines,
          text,
          on,
          ...(label ? [label] : []),
        ]),
      [
        ["", "q1", true],
        ["", "a1", true, "start"],
        ["├", "q4", true],
        ["│ ", "a4", true],
        ["└", "q2", false],
        ["  ", "a2", false],
        ["  ", "q3", false],
        ["  ", "a3", false],
      ],
    );
    assert.equal(rows.find(({ id }) => id === here)?.text, "a4");
    assert.equal(stay, true);
    const found = await opened.chat.tree("no-tools", "user q3");
    assert.deepEqual(
      found.rows.map(({ text }) => text),
      ["q3"],
    );
  });

  it("goes over a compaction in both directions", async () => {
    const opened = await open();
    const { root, chat } = opened;
    await talk(opened, 1, 3);
    await root.commit(async (tx) => {
      await tx.appendEntry(root.id, {
        kind: "test.compaction",
        head: "self",
        model: [{ role: "user", content: "SHORT", timestamp: 1 }],
      } as never);
    }, context);
    await talk(opened, 4, 4);
    assert.deepEqual(await asks(opened, "q5"), ["SHORT", "q4", "a4", "q5"]);
    await go(chat, "a2");
    assert.deepEqual(await asks(opened, "new"), [...pairs(1, 2), "new"]);
    // Twice on this side: the start is written once.
    await go(chat, "a1");
    assert.deepEqual(await asks(opened, "newer"), ["q1", "a1", "newer"]);
    await go(chat, "a4");
    assert.deepEqual(await asks(opened, "back"), ["SHORT", "q4", "a4", "back"]);
    const { items } = await root.entries(
      { order: "ascending" },
      500,
      undefined,
      context,
    );
    assert.equal(items.filter(({ kind }) => kind === "tree.start").length, 2);
  });

  it("goes back behind the agent's own rewind", async () => {
    const opened = await open();
    const { root, chat, script } = opened;
    script(
      fauxAssistantMessage(
        fauxToolCall("navigate_tree", { action: "anchor", name: "work" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("anchored"),
    );
    await say(root, "task");
    script(
      fauxAssistantMessage(
        fauxToolCall("navigate_tree", {
          action: "rewind",
          rewindTo: "work",
          newLabel: "after",
          summaryFocus: "the last instruction, what is done, what is left",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("## Goal\nShip it."),
      fauxAssistantMessage("done"),
    );
    await say(root, `big ${"filler ".repeat(6_000)}`);
    const after = await asks(opened, "next");
    assert.ok(after.join().includes("Ship it."));
    const { rows } = await chat.tree("no-tools", "");
    const left = rows.find(({ text }) => text.startsWith("big filler"));
    assert.equal(left?.on, false);
    // Before the message the rewind left behind.
    assert.equal(
      (await chat.goTo(left?.id ?? "", { summarize: false, signal })).kind,
      "moved",
    );
    const before = await asks(opened, "instead");
    assert.ok(!before.join().includes("Ship it."));
    assert.equal(before.at(-2), "anchored");
    await go(chat, "to next");
    const back = await asks(opened, "on");
    assert.deepEqual(back.slice(0, after.length), after);
  });

  it("summarizes the branch it leaves when asked", async () => {
    const storage = kept(new MemoryStorage());
    const first = await open(storage);
    await talk(first, 1, 3);
    await first.close();
    // No run has started here: the model has to be found first.
    const opened = await open(storage);
    opened.script(fauxAssistantMessage("they tried two more things"));
    assert.deepEqual(await go(opened.chat, "q2", true), {
      kind: "moved",
      text: "q2",
    });
    const request = await asks(opened, "new");
    assert.deepEqual(request.slice(0, 2), ["q1", "a1"]);
    assert.match(request[2] ?? "", /they tried two more things/);
    assert.equal(request.length, 4);
    assert.match(
      (await linesOf(opened.root)).join(),
      /before "q2" · 4 messages summarized/,
    );
    await go(opened.chat, "a3");
    assert.deepEqual(await asks(opened, "more"), [...pairs(1, 3), "more"]);
  });

  it("stays there after a restart when the way back leads over a name", async () => {
    const storage = kept(new MemoryStorage());
    const opened = await open(storage);
    const { chat } = opened;
    await talk(opened, 1, 2);
    await chat.setLabel(await rowOf(chat, "a2"), "good");
    await talk(opened, 3, 4);
    assert.deepEqual(await go(chat, "q3"), { kind: "moved", text: "q3" });
    await opened.close();
    const again = await open(storage);
    assert.deepEqual(await asks(again, "new"), [...pairs(1, 2), "new"]);
  });

  it("stops a compaction in the background, which has what it leaves", async () => {
    const opened = await open(undefined, {
      enabled: true,
      reserveTokens: 1_000,
      keepRecentTokens: 1,
      backgroundTokens: 198_990,
    });
    const { root, chat, script, requests } = opened;
    let compacting = 0;
    // The compaction and the reply ask in any order.
    const either: FauxResponseStep = async (ctx, options) => {
      if (words(ctx.messages.at(-1) as Message) === "q3") {
        return fauxAssistantMessage("a3");
      }
      compacting++;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_000);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return fauxAssistantMessage("COMPACTED");
    };
    script(fauxAssistantMessage("a1"));
    await say(root, "q1");
    script(either, either, either, either);
    await say(root, "q3");
    while (compacting === 0) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(await go(chat, "q3"), { kind: "moved", text: "q3" });
    await new Promise((resolve) => setTimeout(resolve, 3_200));
    const own = said((await root.context(context)).messages as Message[]);
    assert.deepEqual(own, ["q1", "a1"]);
    assert.ok(requests.length > 0);
  });

  it("answers a message that comes during the summary at once", async () => {
    const opened = await open();
    const { root, chat, script } = opened;
    await talk(opened, 1, 3);
    let late: Promise<unknown> | undefined;
    script(async (_ctx, options) => {
      late = say(root, "late");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return fauxAssistantMessage("a summary");
    }, fauxAssistantMessage("to late"));
    const from = Date.now();
    assert.deepEqual(await go(chat, "q2", true), {
      kind: "refused",
      why: "new-message",
    });
    await late;
    assert.ok(Date.now() - from < 5_000);
    assert.deepEqual(said(opened.requests.at(-1)), [...pairs(1, 3), "late"]);
  });

  it("leaves a compaction alone that a new message waits for", async () => {
    const opened = await open(undefined, {
      enabled: true,
      reserveTokens: 199_000,
      keepRecentTokens: 1,
      backgroundTokens: 0,
    });
    const { root, chat, script } = opened;
    await talk(opened, 1, 3);
    const long = `late ${"x".repeat(8_000)}`;
    let late: Promise<unknown> | undefined;
    let compacting = false;
    let aborted = false;
    script(
      // The summary of the move ends while the message's own compaction runs.
      async () => {
        late = say(root, long);
        while (!compacting) await new Promise((r) => setTimeout(r, 10));
        return fauxAssistantMessage("a summary");
      },
      async (_ctx, options) => {
        compacting = true;
        await new Promise((resolve) => setTimeout(resolve, 500));
        aborted = options?.signal?.aborted ?? false;
        return fauxAssistantMessage("COMPACTED");
      },
      fauxAssistantMessage("to late"),
    );
    assert.deepEqual(await go(chat, "q2", true), {
      kind: "refused",
      why: "new-message",
    });
    await late;
    assert.equal(aborted, false);
    const request = said(opened.requests.at(-1));
    assert.match(request[0] ?? "", /COMPACTED/);
    assert.equal(request.at(-1), long);
    const own = said((await root.context(context)).messages as Message[]);
    assert.equal(own.at(-1), "to late");
    assert.deepEqual(await linesOf(root), []);
  });

  it("stays where it is when a message comes during the summary", async () => {
    const opened = await open();
    const { root, chat, script } = opened;
    await talk(opened, 1, 3);
    let late: Promise<unknown> | undefined;
    script(async () => {
      late = say(root, "late");
      await new Promise((resolve) => setTimeout(resolve, 300));
      return fauxAssistantMessage("a summary");
    }, fauxAssistantMessage("to late"));
    assert.deepEqual(await go(chat, "q2", true), {
      kind: "refused",
      why: "new-message",
    });
    await late;
    assert.deepEqual(said(opened.requests.at(-1)), [...pairs(1, 3), "late"]);
    assert.deepEqual(await linesOf(root), []);
  });
});
