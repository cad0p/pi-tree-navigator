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
  type Extension,
  GenerationTask,
  Harness,
  hook,
  InboxDoc,
  LiveDoc,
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
import { type HarnessHost, IDLE_WAKE_KIND } from "./harness.ts";
import type { Line } from "./lines.ts";
import { Mirror, type NativeDraft } from "./mirror.ts";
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
  more: {
    said?: HarnessHost["said"];
    folderFile?: HarnessHost["folderFile"];
    notify?: HarnessHost["notify"];
    /** A model whose cache is worth something, so that an idle chat is rewound. */
    priced?: boolean;
    tool?: ToolRegistration;
    /** A part of the system prompt, asked for at every request. */
    part?: () => string;
    /** The model takes a change of the system prompt where it stands. */
    inPlace?: boolean;
    /** Another extension that changes what goes out, before this one or after. */
    other?: { extension: Extension; first: boolean };
  } = {},
) {
  const agentDir = mkdtempSync(join(tmpdir(), "tree-"));
  cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
  // As Pi Roam sets it: what waits goes together.
  const settings = () => ({
    compaction,
    followUpMode: "all" as const,
    ...(more.priced && { cacheWarming: "idle" }),
  });
  const cost = { input: 1_000, output: 1, cacheRead: 100, cacheWrite: 1_250 };
  const faux = fauxProvider({
    models: [
      {
        id: "m",
        contextWindow: 200_000,
        maxTokens: 1_000,
        ...(more.priced && { cost }),
      },
    ],
  });
  if (more.inPlace) {
    Object.assign(faux.getModel(), {
      compat: { supportsMidConvoSystemMessages: true },
    });
  }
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
      notify: more.notify ?? (() => {}),
      log: (text) => logs.push(text),
      said: more.said,
      folderFile: more.folderFile,
      docs: { live: LiveDoc, inbox: InboxDoc },
    },
    bindCore({ agentDir, settings }),
  );
  const registry = createRegistry();
  if (more.other?.first) registry.install(more.other.extension);
  registry.install(tree.extension);
  if (more.other?.first === false) registry.install(more.other.extension);
  if (more.tool) registry.install({ name: "script", tools: [more.tool] });
  if (more.part) {
    registry.install({
      name: "prompt",
      sections: [{ key: "part", render: more.part }],
    });
  }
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
  /** The idle timers this chat has stored. */
  const wakes = async () => {
    const { tasks = [] } = (await harness?.inspect(context)) ?? {};
    return tasks.filter(({ record }) => record.kind === IDLE_WAKE_KIND).length;
  };
  return { root, chat, script, requests, logs, close, wakes };
}

async function say(root: Conversation, content: string, author?: string) {
  const entry = author && {
    entry: { kind: "pi.harness.input", data: { author: { kind: author } } },
  };
  const submission = await root.submit(
    { type: "input", content, ...entry },
    context,
  );
  return await submission.wait(context);
}

/** The messages that wait for the chat. */
async function waiting(root: Conversation) {
  return await root.commit(async (tx) => {
    const { items } = await tx.doc(InboxDoc, root.id);
    return items.map((item) =>
      item.mode === "write" ? "a write" : String(item.content),
    );
  }, context);
}

async function until(done: () => Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("it never came");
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
      'Went back to before "q3" · 16 messages kept in the tree',
    ]);

    assert.deepEqual(await go(chat, "a10"), { kind: "moved" });
    assert.deepEqual(await asks(opened, "more"), [...pairs(1, 10), "more"]);
    assert.equal(
      (await linesOf(root)).at(-1),
      'Went to another branch, at "a10" · 2 messages kept in the tree',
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

  it("keeps what another plugin put into an entry, wherever the chat goes", async () => {
    // As pi-napkin places the vault's text: a copy in front of the first
    // message, and the entry that brought it left out.
    const storage = kept(new MemoryStorage());
    const opened = await open(storage);
    const { root, chat, script, requests } = opened;
    const anchor = (name: string) =>
      script(
        fauxAssistantMessage(
          fauxToolCall("navigate_tree", { action: "anchor", name }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("at " + name),
      );
    anchor("early");
    await say(root, "the first task");
    const vault = { role: "user", content: "the vault", timestamp: 1 } as const;
    const { items } = await root.entries(
      { order: "ascending" },
      100,
      undefined,
      context,
    );
    const task = items.find((e) => e.model?.some((m) => m.role === "user"));
    assert.ok(task?.model);
    const { id, model } = task;
    await root.commit(async (tx) => {
      const brought = await tx.appendEntry(root.id, {
        kind: "other.text",
        model: [vault],
      });
      await tx.appendEntry(root.id, {
        kind: "other.order",
        edits: [
          { target: brought.id, action: "omit" },
          { target: id, action: "replace", messages: [vault, ...model] },
        ],
      });
    }, context);
    const first = ["the vault", "the first task"];
    anchor("work");
    await say(root, "the second task");
    assert.deepEqual(said(requests.at(-1)).slice(0, 2), first);
    // "early" stands before the entry that put the text there.
    for (const rewindTo of ["work", "early"]) {
      const before = requests.at(-1) ?? [];
      script(
        fauxAssistantMessage(
          fauxToolCall("navigate_tree", {
            action: "rewind",
            rewindTo,
            newLabel: "after-" + rewindTo,
            summaryFocus: "the last instruction, what is done, what is left",
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("## Goal\nShip it."),
        fauxAssistantMessage("done"),
      );
      await say(root, "filler ".repeat(6_000));
      const [summary = [], after = []] = requests.slice(-2);
      assert.deepEqual(said(summary.slice(0, before.length)), said(before));
      assert.deepEqual(said(after).slice(0, 2), first);
      assert.ok(said(after).join().includes("Ship it."));
    }
    assert.ok(!said(requests.at(-1)).includes("the second task"));
    await go(chat, "at work");
    const there = await asks(opened, "on");
    assert.deepEqual(there.slice(0, 2), first);
    assert.equal(there.filter((text) => text === "the vault").length, 1);
    await opened.close();
    const again = await open(storage);
    assert.deepEqual((await asks(again, "more")).slice(0, 2), first);
    await go(again.chat, "at early");
    assert.deepEqual((await asks(again, "last")).slice(0, 2), first);
  });

  it("keeps the rest of another plugin's edit when one part is edited again", async () => {
    const kit = bindCore({ agentDir: tmpdir(), settings: () => ({}) });
    const user = (content: string): Message => ({
      role: "user",
      content,
      timestamp: 1,
    });
    const editAgain = async (edit: object) => {
      const mirror = new Mirror(kit, tmpdir(), "c1");
      mirror.replay([
        { id: 1, kind: "other", model: [user("one"), user("two")] },
        { id: 2, kind: "other", edits: [{ target: 1, ...edit } as never] },
      ]);
      mirror.sm.appendContextEdit("d1.0", { content: "ours" });
      const drafts: NativeDraft[] = [];
      await mirror.save((change) =>
        change(async (draft) => drafts.push(draft) + 2),
      );
      return drafts[0]?.edits?.[0]?.messages?.map(words);
    };
    const messages = [user("new one"), user("new two"), user("more")];
    assert.deepEqual(await editAgain({ action: "replace", messages }), [
      "ours",
      "new two",
      "more",
    ]);
    // What was taken out stays out.
    assert.deepEqual(await editAgain({ action: "omit" }), ["ours"]);
  });

  it("quotes what the person typed after the agent's rewind", async () => {
    const sender = `<sender kind="person" person="${"0".repeat(36)}" name="Ada Lovelace"/>`;
    const opened = await open(undefined, undefined, {
      said: (_input, content) =>
        words({ content } as Message).replace(sender, ""),
    });
    const { root, script } = opened;
    script(
      fauxAssistantMessage(
        fauxToolCall("navigate_tree", { action: "anchor", name: "work" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("anchored"),
    );
    await say(root, `${sender}the first task`);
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
    await say(root, `${sender}the last request ${"filler ".repeat(6_000)}`);
    const done = said(opened.requests.at(-1)).at(-1) ?? "";
    assert.match(done, /The latest user message is "the last request filler/);
    assert.match(done, /"the first task" \([\d-]+\) is older/);
    assert.ok(!done.includes("<sender"));
    assert.deepEqual(opened.logs, []);
  });

  it("puts a change of the system prompt in front after a rewind that doesn't say it stays", async () => {
    let part = "one";
    const opened = await open(undefined, undefined, { part: () => part });
    const { root, script, requests } = opened;
    const parts = (messages: readonly Message[] = []) =>
      messages.flatMap((message, at) =>
        message.role === "system"
          ? [[at, message.sections?.part?.match(/one|two|three|four/)?.[0]]]
          : [],
      );
    script(
      fauxAssistantMessage(
        fauxToolCall("navigate_tree", { action: "anchor", name: "work" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("anchored"),
    );
    await say(root, "the first task");
    part = "two";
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
    await say(root, `the last request ${"filler ".repeat(6_000)}`);
    const before = requests.at(-3) ?? [];
    assert.deepEqual(parts(before), [
      [0, "one"],
      [before.length - 1, "two"],
    ]);
    const after = requests.at(-1) ?? [];
    assert.deepEqual(parts(after), [[0, "two"]]);
    assert.match(words(after.at(-1) as Message), /^\[rewind to 'work'/);

    // The next requests begin with the same messages: the cache holds them.
    part = "three";
    await talk(opened, 1, 2);
    const later = requests.at(-1) ?? [];
    assert.deepEqual(later.slice(0, after.length), after);
    assert.deepEqual(
      parts(later).map(([, text]) => text),
      ["two", "three"],
    );

    // A second rewind that leaves a change out: in front again, and it stays.
    part = "four";
    script(
      fauxAssistantMessage(
        fauxToolCall("navigate_tree", {
          action: "rewind",
          rewindTo: "after",
          newLabel: "again",
          summaryFocus: "the last instruction, what is done, what is left",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("## Goal\nShip it twice."),
      fauxAssistantMessage("done again"),
    );
    await say(root, `one more request ${"filler ".repeat(6_000)}`);
    const second = requests.at(-1) ?? [];
    assert.deepEqual(parts(second), [[0, "four"]]);
    assert.match(words(second.at(-1) as Message), /^\[rewind to 'after'/);
    await talk(opened, 3, 3);
    assert.deepEqual(requests.at(-1)?.slice(0, second.length), second);
    assert.deepEqual(opened.logs, []);
  });

  /** The agent rewinds to `to`; the summary request, and the first one after it. */
  async function rewound(
    { root, script, requests }: Opened,
    to: string,
    label: string,
  ) {
    script(
      fauxAssistantMessage(
        fauxToolCall("navigate_tree", {
          action: "rewind",
          rewindTo: to,
          newLabel: label,
          summaryFocus: "the last instruction, what is done, what is left",
        }),
        { stopReason: "toolUse" },
      ),
      // A real provider shows each body before it goes out.
      async (_ctx, streamOptions, _state, model) => {
        await streamOptions?.onPayload?.({ messages: [] }, model);
        return fauxAssistantMessage("## Goal\nShip it.");
      },
      fauxAssistantMessage("done"),
    );
    await say(root, `the last request ${"filler ".repeat(6_000)}`);
    const [summary = [], after = []] = requests.slice(-2);
    return { summary, after };
  }

  const tool = (name: string, text: string) => `### ${name}\n${text}`;
  const filler = "filler ".repeat(400);

  for (const { size, stays } of [
    { size: "small", stays: true },
    { size: "large", stays: false },
  ]) {
    it(`${stays ? "leaves the system prompt as it is" : "puts the change in front"} after a rewind to the start when a ${size} part of it has changed`, async () => {
      const list = (...parts: string[]) => parts.join("\n\n");
      const bash = tool("bash", filler);
      let part = list(tool("read", "one"), bash);
      const storage = kept(new MemoryStorage());
      const options = { part: () => part, inPlace: true };
      const opened = await open(storage, undefined, options);
      const { requests } = opened;
      await talk(opened, 1, 1);
      const more = stays ? "" : "filler ".repeat(6_000);
      part = list(bash, tool("read", `two ${more}`));
      const { summary, after } = await rewound(opened, "start", "after");
      const texts = after.map(words);
      const change = texts.findIndex((t) => t.startsWith("[The system prompt"));
      if (stays) {
        // The front, and the first question.
        assert.deepEqual(after.slice(0, 2), summary.slice(0, 2));
        assert.equal(after.filter((m) => m.role === "system").length, 1);
        assert.match(texts[change - 1] ?? "", /Ship it/);
        assert.match(texts[change] ?? "", /### read\ntwo/);
        assert.doesNotMatch(texts[change] ?? "", /### bash/);
      } else {
        assert.equal(change, -1);
        assert.match(
          after[0]?.role === "system" ? (after[0].sections?.part ?? "") : "",
          /### read\ntwo/,
        );
      }
      assert.match(texts.at(-1) ?? "", /^\[rewind to 'start'/);

      // The next requests begin with the same messages, after a restart too.
      part = list(bash, tool("read", "three"));
      await talk(opened, 2, 2);
      assert.deepEqual(requests.at(-1)?.slice(0, after.length), after);
      // Closing may cut off the end of the run, which is a line of its own.
      assert.deepEqual(opened.logs, []);
      await opened.close();
      const again = await open(storage, undefined, options);
      await talk(again, 3, 3);
      const later = again.requests.at(-1) ?? [];
      assert.deepEqual(later.slice(0, after.length), after);

      // A second rewind to the start: the same front once more.
      assert.deepEqual(again.logs, []);
      if (!stays) return;
      const second = await rewound(again, "start", "again");
      assert.deepEqual(second.after.slice(0, 2), summary.slice(0, 2));
      assert.match(second.after.map(words).join(), /### read\nthree/);
      // And one to the first summary's successor keeps that summary too.
      part = list(bash, tool("read", "four"));
      const third = await rewound(again, "again", "last");
      const at = third.after.findIndex((m) => /Ship it/.test(words(m)));
      assert.deepEqual(
        third.after.slice(0, at + 1),
        third.summary.slice(0, at + 1),
      );
      assert.match(third.after.map(words).join(), /### read\nfour/);
      assert.deepEqual(again.logs, []);
    });
  }

  for (const first of [true, false]) {
    it(`leaves what a hook ${first ? "before" : "after"} it changed in the request`, async () => {
      const extension: Extension = {
        name: "words",
        hooks: [
          hook(GenerationTask, {
            beforeRequest: ({ messages }) => ({
              messages: messages.map((m) =>
                m.role === "user" && words(m).startsWith("q")
                  ? { ...m, content: `Pier: ${words(m)}` }
                  : m,
              ),
            }),
          }),
        ],
      };
      const opened = await open(undefined, undefined, {
        inPlace: true,
        other: { extension, first },
      });
      await talk(opened, 1, 1);
      const { after } = await rewound(opened, "start", "after");
      assert.equal(words(after[1] as Message), "Pier: q1");
      await talk(opened, 2, 2);
      const request = opened.requests.at(-1) ?? [];
      assert.equal(words(request[1] as Message), "Pier: q1");
      assert.equal(words(request.at(-1) as Message), "Pier: q2");
      assert.deepEqual(opened.logs, []);
    });
  }

  const instruction = (message: Message) =>
    /Summarize only messages/.test(words(message));
  const behind = { role: "user", content: "keep going", timestamp: 9 } as const;
  const doings: [string, (messages: Message[]) => Message[]][] = [
    ["adds a message behind it", (messages) => [...messages, behind]],
    ["takes it out", (messages) => messages.filter((m) => !instruction(m))],
    ["puts something else in the chat's place", () => [behind]],
  ];
  for (const changed of [false, true]) {
    for (const [what, change] of doings) {
      it(`ends a rewind's request at its instruction when a hook before it ${what}${changed ? " and the system prompt has changed" : ""}`, async () => {
        let part = "one";
        const extension: Extension = {
          name: "more",
          hooks: [
            hook(GenerationTask, {
              beforeRequest: ({ messages }) => {
                if (messages.some(instruction)) {
                  return { messages: change([...messages]) };
                }
                if (changed && messages.length > 3) part = "two";
                return undefined;
              },
            }),
          ],
        };
        const opened = await open(undefined, undefined, {
          inPlace: true,
          part: () => part,
          other: { extension, first: true },
        });
        await talk(opened, 1, 1);
        const { summary } = await rewound(opened, "start", "after");
        const at = summary.findIndex(instruction);
        assert.deepEqual(
          summary.slice(at).map(({ role }) => role),
          changed ? ["user", "system"] : ["user"],
        );
        assert.deepEqual(said(summary).slice(0, 2), ["q1", "a1"]);
        assert.deepEqual(opened.logs, []);
      });
    }
  }

  it("sends what a hook puts in the chat's place when no rewind waits", async () => {
    let replaces = false;
    const extension: Extension = {
      name: "more",
      hooks: [
        hook(GenerationTask, {
          beforeRequest: () => (replaces ? { messages: [behind] } : undefined),
        }),
      ],
    };
    const opened = await open(undefined, undefined, {
      other: { extension, first: true },
    });
    await talk(opened, 1, 1);
    await rewound(opened, "start", "after");
    replaces = true;
    await talk(opened, 2, 2);
    assert.deepEqual(opened.requests.at(-1), [behind]);
    assert.deepEqual(opened.logs, []);
  });

  it("leaves a hook's change of an old rewind's instruction", async () => {
    let old = false;
    const extension: Extension = {
      name: "more",
      hooks: [
        hook(GenerationTask, {
          beforeRequest: ({ messages }) =>
            old
              ? { messages: messages.filter((m) => !instruction(m)) }
              : undefined,
        }),
      ],
    };
    const opened = await open(undefined, undefined, {
      other: { extension, first: true },
    });
    await talk(opened, 1, 1);
    await rewound(opened, "start", "after");
    await go(opened.chat, "## Goal Ship it.");
    old = true;
    await talk(opened, 2, 2);
    const request = said(opened.requests.at(-1));
    assert.deepEqual(request.slice(-2), ["## Goal\nShip it.", "q2"]);
    assert.ok(!opened.requests.at(-1)?.some(instruction));
    assert.deepEqual(opened.logs, []);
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

  it("stores the idle timer only once a rewind can come of it", async () => {
    const opened = await open(undefined, undefined, { priced: true });
    const { chat, logs, wakes } = opened;
    await talk(opened, 1, 2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await wakes(), 0);
    await chat.setLabel(await rowOf(chat, "a1"), "good");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await wakes(), 0);
    await chat.setLabel(await rowOf(chat, "a1"), "anchor:start");
    await until(async () => (await wakes()) === 1);
    assert.deepEqual(logs, []);
  });

  it("stores the idle timer after a move, which may bring an anchor back", async () => {
    const opened = await open(undefined, undefined, { priced: true });
    const { chat, logs, wakes } = opened;
    await talk(opened, 1, 2);
    assert.equal(await wakes(), 0);
    await go(chat, "q2");
    await until(async () => (await wakes()) === 1);
    assert.deepEqual(logs, []);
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

  it("keeps a message that comes during the summary, and answers it from there", async () => {
    const opened = await open();
    const { root, chat, script } = opened;
    await talk(opened, 1, 3);
    let late: Promise<unknown> | undefined;
    script(async () => {
      late = say(root, "late");
      await until(async () => (await waiting(root)).length === 1);
      // A page may look at the tree meanwhile.
      assert.equal((await chat.tree("no-tools", "")).rows.length > 0, true);
      return fauxAssistantMessage("a summary");
    }, fauxAssistantMessage("to late"));
    assert.deepEqual(await go(chat, "q2", true), { kind: "moved", text: "q2" });
    await late;
    const request = said(opened.requests.at(-1));
    assert.deepEqual(request.slice(0, 2), ["q1", "a1"]);
    assert.match(request[2] ?? "", /a summary/);
    assert.deepEqual(request.slice(3), ["late"]);
    assert.deepEqual(await waiting(root), []);
    assert.deepEqual(opened.logs, []);
  });

  it("sends the messages from where the chat is when the summary fails or is cancelled", async () => {
    const opened = await open();
    const { root, chat, script } = opened;
    await talk(opened, 1, 3);
    script(async () => {
      void say(root, "late").catch(() => {});
      await until(async () => (await waiting(root)).length === 1);
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "no credit",
      });
    }, fauxAssistantMessage("to late"));
    const failed = await go(chat, "q2", true);
    assert.equal(failed.kind, "failed");
    assert.match((failed as { error: string }).error, /no credit/);
    await until(async () => !(await chat.working()));
    assert.deepEqual(await waiting(root), []);
    assert.deepEqual(said(opened.requests.at(-1)), [...pairs(1, 3), "late"]);

    script(async (_ctx, options) => {
      void say(root, "later").catch(() => {});
      await until(async () => (await waiting(root)).length === 1);
      void chat.cancelMove();
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve()),
      );
      return fauxAssistantMessage("too late");
    }, fauxAssistantMessage("to later"));
    assert.deepEqual(await go(chat, "q2", true), { kind: "cancelled" });
    await until(async () => !(await chat.working()));
    assert.deepEqual(await waiting(root), []);
    assert.deepEqual(said(opened.requests.at(-1)), [
      ...pairs(1, 3),
      "late",
      "to late",
      "later",
    ]);
  });

  it("starts no run for what an agent sent before the move", async () => {
    const opened = await open();
    const { root, chat, script } = opened;
    await talk(opened, 1, 3);
    script(async () => {
      void root.submit(
        { type: "input", content: "report", onAbort: "keep" },
        context,
      );
      await until(async () => (await waiting(root)).length === 1);
      void root.abort(context);
      return fauxAssistantMessage("too late");
    });
    assert.deepEqual(await go(chat, "q2", true), { kind: "cancelled" });
    assert.deepEqual(await waiting(root), ["report"]);
    assert.equal((await go(chat, "q2")).kind, "moved");
    assert.deepEqual(await waiting(root), ["report"]);
    assert.equal(await chat.working(), false);
    assert.deepEqual(await asks(opened, "q4"), [
      ...pairs(1, 1),
      "report",
      "q4",
    ]);
  });

  it("wakes the chat with an agent's report after a cancel, as the CLI does", async () => {
    const opened = await open();
    const { root, chat, script } = opened;
    await talk(opened, 1, 3);
    script(async (_ctx, options) => {
      void root.submit(
        { type: "input", content: "report", onAbort: "keep" },
        context,
      );
      await until(async () => (await waiting(root)).length === 1);
      void chat.cancelMove();
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve()),
      );
      return fauxAssistantMessage("too late");
    }, fauxAssistantMessage("to the report"));
    assert.deepEqual(await go(chat, "q2", true), { kind: "cancelled" });
    await until(async () => (await waiting(root)).length === 0);
    await until(async () => !(await chat.working()));
    assert.deepEqual(said(opened.requests.at(-1)), [...pairs(1, 3), "report"]);
  });

  it("goes on after a restart, with the message", async () => {
    const storage = kept(new MemoryStorage());
    const first = await open(storage);
    await talk(first, 1, 3);
    let asked = false;
    first.script(async (_ctx, options) => {
      void say(first.root, "late").catch(() => {});
      await until(async () => (await waiting(first.root)).length === 1);
      asked = true;
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve()),
      );
      return fauxAssistantMessage("cut off");
    });
    void go(first.chat, "q2", true).catch(() => {});
    await until(async () => asked);
    await first.close();

    const again = await open(storage);
    again.script(
      fauxAssistantMessage("a summary"),
      fauxAssistantMessage("to late"),
    );
    assert.equal((await again.chat.moving()) !== undefined, true);
    assert.deepEqual(await again.chat.moveEnd(signal), {
      kind: "moved",
      text: "q2",
    });
    await again.root.waitForIdle(context);
    const request = said(again.requests.at(-1));
    assert.match(request[2] ?? "", /a summary/);
    assert.deepEqual(request.slice(3), ["late"]);
  });

  it("frees the chat when the person stops it", async () => {
    const opened = await open();
    const { root, chat, script } = opened;
    await talk(opened, 1, 3);
    script(async (_ctx, options) => {
      void root.abort(context);
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve()),
      );
      return fauxAssistantMessage("too late");
    });
    assert.deepEqual(await go(chat, "q2", true), { kind: "cancelled" });
    assert.deepEqual(await asks(opened, "on"), [...pairs(1, 3), "on"]);
  });
});

describe("the settings of a chat's folder", () => {
  it("count from the next run once the app answers their text", async () => {
    let text: string | undefined;
    const asked: unknown[] = [];
    const notices: string[] = [];
    const opened = await open(undefined, undefined, {
      folderFile: async (id, name) => {
        asked.push([id, name]);
        return name === "tree-navigator.json" ? text : undefined;
      },
      notify: (_id, line) => notices.push(line),
    });
    const { root, script } = opened;
    const run = async (question: string) => {
      script(fauxAssistantMessage("done"));
      await say(root, question);
      await root.waitForIdle(context);
    };
    await run("one");
    assert.deepEqual(notices, []);
    assert.deepEqual(asked[0], [root.id, "tree-navigator.json"]);
    // A value the core refuses, so that it says which file it read.
    text = '{ "maxAnchors": "many" }';
    await run("two");
    assert.equal(notices.length, 1);
    assert.match(notices[0] ?? "", /invalid maxAnchors in project config/);
    // The same text again loads nothing anew.
    await run("three");
    assert.equal(notices.length, 1);
    // A file full of wrong values doesn't fill the chat with notices.
    const wrong = Array.from({ length: 500 }, (_, i) => [`p/${i}`, 1]);
    text = JSON.stringify({ modelOverrides: Object.fromEntries(wrong) });
    await run("four");
    assert.equal(notices.length, 1 + 21);
    assert.match(notices.at(-1) ?? "", /480 more problems/);
    assert.deepEqual(opened.logs, []);
  });

  it("don't let one idle turn follow another when they change at every run", async () => {
    let reads = 0;
    const opened = await open(undefined, undefined, {
      priced: true,
      folderFile: async (_id, name) =>
        name === "tree-navigator.json"
          ? `{ "maxAnchors": ${10 + reads++} }`
          : '{ "maxBackgroundWait": 0.005 }',
    });
    const { root, script, requests } = opened;
    script(
      fauxAssistantMessage(
        fauxToolCall("navigate_tree", { action: "anchor", name: "start" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("filler ".repeat(6_000)),
      ...Array.from({ length: 6 }, () => fauxAssistantMessage("no rewind")),
    );
    await say(root, "the task", "person");
    await say(root, "go on", "person");
    await until(async () => requests.length > 3);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.equal(requests.length, 4);
    assert.deepEqual(opened.logs, []);
  });

  it("start the chat when they can't be read, and a very long wait doesn't end at once", async () => {
    const opened = await open(undefined, undefined, {
      priced: true,
      folderFile: async (_id, name) => {
        if (name === "tree-navigator.json") throw new Error("gone");
        return '{ "maxBackgroundWait": 36000 }';
      },
    });
    const { root, script, requests } = opened;
    script(
      fauxAssistantMessage(
        fauxToolCall("navigate_tree", { action: "anchor", name: "start" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("filler ".repeat(6_000)),
      fauxAssistantMessage("read it"),
      fauxAssistantMessage("an idle turn"),
    );
    await say(root, "the task", "person");
    await say(root, "go on", "person");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(requests.length, 3);
    assert.match(opened.logs[0] ?? "", /tree-navigator.json .* gone/);
  });
});
