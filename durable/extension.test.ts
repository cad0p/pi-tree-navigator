/** The extension in a real pi-durable harness, with a scripted model. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Message } from "@earendil-works/pi-ai";
import {
  CompactionTask,
  type Conversation,
  createRegistry,
  defineTask,
  Harness,
  LiveDoc,
  type Storage,
  type TaskId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  COMPACTION_FAILED_NO_ANCHOR,
  COMPACTION_FAILED_OVERFLOWED_AGAIN,
} from "../extensions/navigate-tree/rewind-hint.ts";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "../node_modules/@earendil-works/pi-ai/dist/providers/faux.js";
import { cacheExpired } from "./chat.ts";
import { createTree } from "./extension.ts";
import { type HarnessHost, readSettings } from "./harness.ts";
import navigateTree from "./index.ts";
import type { Line } from "./lines.ts";
import { TURN_CALL_PREFIX } from "./mirror.ts";
import { bindCore } from "./pi.ts";

const context = BACKGROUND_CONTEXT;
const SUMMARY = "## Goal\nShip the thing.\n\n## Next Steps\n1. Say so.";
const OVERFLOW = fauxAssistantMessage([], {
  stopReason: "error",
  errorMessage: "prompt is too long: 45000 tokens > 40000 maximum",
});
/** Work of about 10,000 tokens, more than a rewind must free. */
const WORK = fauxAssistantMessage("filler ".repeat(6_000));

/** Another plugin's background work: `steps` are how long it sleeps, works, sleeps again. */
const Work = defineTask<
  { steps: number[] },
  { phase: "sleep" | "work"; at: number },
  null,
  object
>({
  name: "other.work",
  version: 1,
  initial: () => ({ phase: "sleep", at: 0 }),
  phases: {
    sleep: async (task, runtime, ctx) => {
      const { at } = task.state.checkpoint;
      const ms = task.input.steps[at];
      await runtime.commit(
        () =>
          ms === undefined
            ? {
                status: "terminal",
                outcome: { status: "completed", result: null },
              }
            : {
                status: "sleeping",
                until: runtime.now() + ms,
                checkpoint: { phase: "work", at: at + 1 },
              },
        ctx,
      );
    },
    work: async (task, runtime, ctx) => {
      const { at } = task.state.checkpoint;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, task.input.steps[at] ?? 0);
        // Closing the harness waits for work under way.
        cleanups.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      await runtime.commit(
        () => ({
          status: "running",
          checkpoint: { phase: "sleep", at: at + 1 },
        }),
        ctx,
      );
    },
  },
  abort: (_task, runtime, ctx) =>
    runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      ctx,
    ),
});
/** Owns an agent's chat, and ends with the agent's work. */
const Owner = defineTask<null, { phase: "done" }, null, object>({
  name: "other.agent",
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_task, runtime, ctx) =>
      runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: null },
        }),
        ctx,
      ),
  },
  abort: (_task, runtime, ctx) =>
    runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      ctx,
    ),
});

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

interface Options {
  files?: Record<string, unknown>;
  storage?: Storage;
  extension?: boolean;
  /** As in Pi Roam, where an update replaces the extension in a process that goes on. */
  updates?: boolean;
  /** What another plugin says after a rewind; only with `updates`. */
  rewound?: HarnessHost["rewound"];
  /** The app lists the model under this provider, as Pi Roam does; replies say "faux". */
  listedAs?: string;
}

async function open({
  files = {},
  storage,
  extension = true,
  updates = false,
  rewound,
  listedAs,
}: Options = {}) {
  const piDir = mkdtempSync(join(tmpdir(), "tree-"));
  cleanups.push(() => rmSync(piDir, { recursive: true, force: true }));
  const all = {
    "settings.json": { compaction: { enabled: false }, cacheWarming: "idle" },
    ...files,
  };
  for (const [name, value] of Object.entries(all)) {
    writeFileSync(join(piDir, name), JSON.stringify(value));
  }
  const faux = fauxProvider({
    models: [
      {
        id: "m",
        contextWindow: 40_000,
        maxTokens: 1_000,
        cost: { input: 1_000, output: 1, cacheRead: 100, cacheWrite: 1_250 },
      },
    ],
  });
  const models = createModels();
  const { provider } = faux;
  models.setProvider(
    listedAs === undefined
      ? provider
      : {
          ...provider,
          id: listedAs,
          getModels: () =>
            provider.getModels().map((m) => ({ ...m, provider: listedAs })),
        },
  );
  const requests: Message[][] = [];
  const script = (...steps: FauxResponseStep[]) => {
    faux.appendResponses(
      steps.map((step) => (ctx, options, state, model) => {
        requests.push(structuredClone(ctx.messages) as Message[]);
        return typeof step === "function"
          ? step(ctx, options, state, model)
          : step;
      }),
    );
  };
  let harness: Harness | undefined;
  const logs: string[] = [];
  const notices: string[] = [];
  const registry = createRegistry();
  let retire = () => {};
  if (updates) {
    const settings = () => readSettings(piDir);
    const tree = createTree(
      {
        agentDir: piDir,
        settings,
        context,
        harness: () => harness,
        readEnv: () => undefined,
        notify: (_id, text) => notices.push(text),
        log: (text) => logs.push(text),
        rewound,
      },
      bindCore({ agentDir: piDir, settings }),
    );
    retire = tree.close;
    registry.install(tree.extension);
  } else if (extension) {
    registry.install(
      navigateTree({
        piDir,
        harness: { open: () => harness, context },
        accounts: { groups: () => [] },
        notice: (text) => notices.push(text),
        log: (text) => logs.push(text),
      }),
    );
  }
  registry.install({ name: "other", tasks: [Work, Owner] });
  const opened = await Harness.open(
    storage ?? new MemoryStorage(),
    {
      models,
      registry,
      settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
    },
    context,
  );
  harness = opened;
  // As both apps do after opening: tasks a restart left go on.
  harness.resume();
  const close = async () => {
    await harness?.close(context);
    harness = undefined;
  };
  cleanups.push(close);
  const model = faux.getModel();
  const root = await harness.root(context, {
    agent: {
      model: { provider: listedAs ?? model.provider, modelId: model.id },
    },
  });
  const background = (input: { steps: number[] }): Promise<TaskId<null>> =>
    opened.commit(
      (tx) =>
        tx.createTask(Work, input, {
          ownership: { kind: "conversation" },
          conversationId: root.id,
          background: true,
        }),
      context,
    );
  /** An agent of this chat at work: as in Pi Roam, an ordinary task below its own one brings its answer. */
  const agent = () =>
    opened.commit(async (tx) => {
      const taskId = await tx.createTask(Owner, null, {
        ownership: { kind: "conversation" },
        conversationId: root.id,
        background: true,
      });
      await tx.createTask(
        Work,
        { steps: [600_000] },
        { ownership: { kind: "task", taskId } },
      );
    }, context);
  /** The compaction pi starts by itself when the context fills up. */
  const compact = () =>
    opened.commit(async (tx) => {
      const taskId = await tx.createTask(
        CompactionTask,
        { reason: "threshold" },
        {
          ownership: { kind: "conversation" },
          conversationId: root.id,
          background: true,
        },
      );
      const live = await tx.doc(LiveDoc, root.id);
      live.compactions = [
        { taskId, trigger: "threshold", blocking: false, attempt: 1 },
      ];
    }, context);
  return {
    root,
    compact,
    script,
    requests,
    logs,
    notices,
    faux,
    close,
    background,
    agent,
    retire: () => retire(),
  };
}

type Opened = Awaited<ReturnType<typeof open>>;

async function say(root: Conversation, content: string, author?: string) {
  const entry = author && {
    entry: { kind: "pi.harness.input", data: { author: { kind: author } } },
  };
  const submission = await root.submit(
    { type: "input", content, ...entry },
    context,
  );
  const settled = await submission.wait(context);
  await dump(root);
  return settled;
}

async function entriesOf(root: Conversation) {
  return (await root.entries({ order: "ascending" }, 500, undefined, context))
    .items;
}

/** A chat with an anchor and enough work after it. */
async function work({ root, script }: Pick<Opened, "root" | "script">) {
  script(anchor("work-start"), fauxAssistantMessage("anchored"));
  await say(root, "the task");
  script(WORK);
  await say(root, "do the work");
}

/** The chat's entries, for a look at a failing test: TREE_DUMP=1. */
async function dump(root: Conversation) {
  if (!process.env.TREE_DUMP) return;
  for (const e of await entriesOf(root)) {
    const line = JSON.stringify({
      h: e.head,
      d: e.data,
      m: e.model,
      x: e.edits,
    });
    console.log(
      e.id,
      e.kind,
      line.replace(/(filler )+/g, "FILLER ").slice(0, 420),
    );
  }
}

async function linesOf(root: Conversation): Promise<string[]> {
  return (await entriesOf(root)).flatMap(
    ({ data }) => (data as { line?: Line } | undefined)?.line?.text ?? [],
  );
}

const textOf = (messages: readonly Message[]) => JSON.stringify(messages);
const rewind = (rewindTo: string) =>
  fauxAssistantMessage(
    fauxToolCall("navigate_tree", {
      action: "rewind",
      rewindTo,
      newLabel: "after-work",
      summaryFocus: "the user's last instruction, what is done, what is left",
    }),
    { stopReason: "toolUse" },
  );
const anchor = (name: string) =>
  fauxAssistantMessage(
    fauxToolCall("navigate_tree", { action: "anchor", name }),
    { stopReason: "toolUse" },
  );

/** Waits for work outside a run. */
async function until(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, "timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("the extension on pi-durable", () => {
  it("leaves an ordinary chat's requests as they are", async () => {
    const chats = [await open(), await open({ extension: false })];
    for (const { root, script } of chats) {
      script(fauxAssistantMessage("one"), fauxAssistantMessage("two"));
      await say(root, "first");
      await say(root, "second");
    }
    const [mine, plain] = chats.map(({ requests }) =>
      requests.map((messages) =>
        messages
          .filter(({ role }) => role !== "system")
          .map(({ role, content }) => ({ role, content })),
      ),
    );
    assert.deepEqual(mine, plain);
    assert.deepEqual(chats[0]?.logs, []);
  });

  it("collapses the work since an anchor into the model's summary", async () => {
    const { root, script, requests, logs } = await open();
    await work({ root, script });
    script(
      rewind("work-start"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("done"),
    );
    const settled = await say(root, "go on");
    assert.deepEqual(logs, []);
    assert.equal(settled.status, "done");
    const last = requests.at(-1) ?? [];
    assert.ok(!textOf(last).includes("filler"));
    assert.ok(textOf(last).includes("Ship the thing."));
    // One line says all of it.
    const lines = await linesOf(root);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? "",
      /^Jumped back to "work-start" · \d+ messages summarized · context [\d.]+% → [\d.]+% of /,
    );
    // Everything up to the anchor goes out byte for byte as before.
    const before = requests[1] ?? [];
    const head = before.slice(0, 3);
    assert.deepEqual(last.slice(0, 3), head);
    // The next turn still runs on the rewound context.
    script(fauxAssistantMessage("yes"));
    await say(root, "still there?");
    assert.ok(!textOf(requests.at(-1) ?? []).includes("filler"));
  });

  it("puts what other plugins say after a rewind behind its summary", async () => {
    let seen: readonly string[] = [];
    const { root, script, requests, logs } = await open({
      updates: true,
      rewound: async (_id, shown) => {
        seen = shown;
        return [{ from: "notes", text: "A note has changed." }];
      },
    });
    await work({ root, script });
    script(
      rewind("work-start"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("done"),
    );
    await say(root, "go on");
    assert.deepEqual(logs, []);
    assert.ok(seen.includes("the task"));
    assert.ok(!seen.includes("do the work"));
    const last = (requests.at(-1) ?? []).map((message) => textOf([message]));
    const at = last.findIndex((text) => text.includes("Ship the thing."));
    assert.ok(last[at + 1]?.includes("A note has changed."));
    // What stays goes out as before, so the provider's cache holds.
    assert.deepEqual(requests.at(-1)?.slice(0, at), requests[1]?.slice(0, at));
  });

  for (const listedAs of [undefined, "an-account"]) {
    const under = listedAs ? ", listed under an account" : "";
    it(`rewinds by itself when the context is too long${under}`, async () => {
      const { root, script, requests, logs } = await open({
        files: { "tree-navigator.json": { rewindHintReserveTokens: 20_000 } },
        listedAs,
      });
      await work({ root, script });
      script(
        OVERFLOW,
        rewind("work-start"),
        fauxAssistantMessage(SUMMARY),
        fauxAssistantMessage("done"),
      );
      const settled = await say(root, "go on");
      assert.deepEqual(logs, []);
      assert.equal(settled.status, "done");
      assert.ok(!textOf(requests.at(-1) ?? []).includes("filler"));
      assert.ok(!textOf(requests.at(-1) ?? []).includes(TURN_CALL_PREFIX));
    });
  }

  it("fails as the CLI does when there is nothing to rewind to", async () => {
    const { root, script, logs } = await open({
      files: {
        "tree-navigator.json": {
          anchorStartAfterTurns: 50,
          rewindHintReserveTokens: 20_000,
        },
      },
    });
    // The first run itself is too long: the start anchor comes when a run ends well.
    script(OVERFLOW);
    const settled = await say(root, "do the work");
    assert.deepEqual(logs, []);
    assert.equal(settled.status, "unanswered");
    const failed = (await linesOf(root)).filter((line) =>
      line.includes(COMPACTION_FAILED_NO_ANCHOR),
    );
    assert.equal(failed.length, 1);
  });

  it("fails as the CLI does when the forced rewind is too long as well", async () => {
    const { root, script, logs } = await open({
      files: { "tree-navigator.json": { rewindHintReserveTokens: 20_000 } },
    });
    script(WORK);
    await say(root, "do the work");
    script(OVERFLOW, OVERFLOW);
    const settled = await say(root, "go on");
    assert.deepEqual(logs, []);
    assert.equal(settled.status, "unanswered");
    const failed = (await linesOf(root)).filter((line) =>
      line.includes(COMPACTION_FAILED_OVERFLOWED_AGAIN),
    );
    assert.equal(failed.length, 1);
  });

  it("goes on after a restart", async () => {
    const storage = kept(new MemoryStorage());
    const first = await open({ storage });
    await work(first);
    first.script(
      rewind("work-start"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("done"),
    );
    await say(first.root, "go on");
    first.script(fauxAssistantMessage("yes"));
    await say(first.root, "still there?");
    await first.close();
    const second = await open({ storage });
    second.script(rewind("after-work"), fauxAssistantMessage("ok"));
    await say(second.root, "and now?");
    assert.deepEqual(second.logs, []);
    const before = first.requests.at(-1) ?? [];
    assert.deepEqual(second.requests[0]?.slice(0, before.length), before);
  });

  /** A chat worth rewinding, closed while its idle timer runs. */
  async function closedWhileIdle(timestamp = Date.now()) {
    const storage = kept(new MemoryStorage());
    const files = { "background-work.json": { maxBackgroundWait: 0.05 } };
    const first = await open({ storage, files });
    await work(first);
    first.script(fauxAssistantMessage("read it", { timestamp }));
    await say(first.root, "go on");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await first.close();
    assert.deepEqual(first.logs, []);
    return { storage, files };
  }

  it("keeps the idle timer over a restart", async () => {
    const second = await open(await closedWhileIdle());
    second.script(
      rewind("work-start"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("waiting for you"),
    );
    await until(() => second.faux.getPendingResponseCount() === 0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(second.logs, []);
    assert.equal(second.requests.length, 3);
    assert.ok(!textOf(second.requests.at(-1) ?? []).includes("filler"));
  });

  it("says why it skips an idle rewind a restart made pointless", async () => {
    const hourAgo = Date.now() - 60 * 60_000;
    const second = await open(await closedWhileIdle(hourAgo));
    await until(() => second.notices.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(second.logs, []);
    assert.equal(second.requests.length, 0);
    assert.equal(second.notices.length, 1);
    assert.match(second.notices[0] ?? "", /no rewind after 3s idle/);
  });

  it("knows a plugin update from a restart", () => {
    const minute = 60_000;
    const facts = { now: 30 * minute, due: 30 * minute, repliedAt: 0 };
    const lifetimeMs = 5 * minute;
    const cold = (processStartedAt: number | undefined, more = {}) =>
      cacheExpired({ ...facts, lifetimeMs, processStartedAt, ...more });
    assert.equal(cold(undefined), true);
    assert.equal(cold(10 * minute), true);
    assert.equal(cold(-10 * minute), false);
    assert.equal(cold(-10 * minute, { now: 32 * minute }), true);
    assert.equal(cold(undefined, { lifetimeMs: 60 * minute }), false);
  });

  it("stops its idle timer when an update replaces it", async () => {
    const chat = await open({
      updates: true,
      files: { "background-work.json": { maxBackgroundWait: 0.02 } },
    });
    await work(chat);
    chat.script(fauxAssistantMessage("read it"));
    await say(chat.root, "go on");
    const sent = chat.requests.length;
    chat.script(rewind("work-start"));
    chat.retire();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.equal(chat.requests.length, sent);
  });

  it("leaves an idle chat alone that only agents wrote in", async () => {
    const { root, script, requests, logs } = await open({
      files: { "background-work.json": { maxBackgroundWait: 0.005 } },
    });
    script(anchor("work-start"), fauxAssistantMessage("anchored"));
    await say(root, "the task", "agent");
    script(WORK);
    await say(root, "do the work", "agent");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(requests.length, 3);
    // Once a person writes, the chat is theirs, whoever writes last.
    script(fauxAssistantMessage("yes"));
    await say(root, "may I?", "person");
    script(
      rewind("work-start"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("waiting for you"),
    );
    await until(() => requests.length >= 7);
    assert.deepEqual(logs, []);
  });

  /** A chat whose idle rewind is due 1.2 s after `before`. */
  async function idleWith(before: (chat: Opened) => Promise<unknown>) {
    const chat = await open({
      files: { "background-work.json": { maxBackgroundWait: 0.02 } },
    });
    await work(chat);
    chat.script(fauxAssistantMessage("read it"));
    await say(chat.root, "go on");
    chat.script(
      rewind("work-start"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("waiting for you"),
    );
    await before(chat);
    return chat;
  }

  for (const [what, start] of [
    ["another plugin sleeps", (c) => c.background({ steps: [600_000] })],
    ["another plugin works", (c) => c.background({ steps: [0, 600_000] })],
    ["an agent runs", (c) => c.agent()],
  ] satisfies [string, (chat: Opened) => Promise<unknown>][]) {
    it(`rewinds an idle chat while ${what}`, async () => {
      const chat = await idleWith(start);
      await until(() => chat.faux.getPendingResponseCount() === 0);
      assert.deepEqual(chat.logs, []);
      assert.ok(
        (await linesOf(chat.root)).some((line) => line.includes("idle")),
      );
    });
  }

  it("doesn't rewind a chat that is being compacted", async () => {
    const { root, script, compact, logs } = await open({
      files: { "background-work.json": { maxBackgroundWait: 0.02 } },
    });
    await work({ root, script });
    script(fauxAssistantMessage("read it"));
    await say(root, "go on");
    let end: (() => void) | undefined;
    script(
      () =>
        new Promise((resolve) => {
          end = () => resolve(fauxAssistantMessage("COMPACTED"));
        }),
    );
    await compact();
    await until(() => end !== undefined);
    const before = (await entriesOf(root)).length;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.equal((await entriesOf(root)).length, before);
    assert.deepEqual(logs, []);
    end?.();
  });

  it("rewinds an idle chat once", async () => {
    const { root, script, requests, logs, faux } = await open({
      files: { "background-work.json": { maxBackgroundWait: 0.005 } },
    });
    await work({ root, script });
    script(
      fauxAssistantMessage("read it"),
      rewind("work-start"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("waiting for you"),
    );
    await say(root, "go on");
    await until(() => faux.getPendingResponseCount() === 0);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.deepEqual(logs, []);
    assert.equal(requests.length, 7);
    assert.ok(!textOf(requests.at(-1) ?? []).includes("filler"));
    assert.ok((await linesOf(root)).some((line) => line.includes("idle")));
  });
});
