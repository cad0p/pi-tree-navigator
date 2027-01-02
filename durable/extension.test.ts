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

/**
 * The provider as Pi Roam names it: a session's model reference holds the provider thing's own id,
 * and a request's model is keyed by it too (roam-accounts.ts, pi-fallback-provider's providers.ts).
 * Nothing here spells a provider the way an account or a kind of provider is spelled.
 */
const PROVIDER = "0f1d6f0a-2f1b-5d3c-9e77-3a5b6c7d8e9f";

/** What that provider is called where a person reads it: the account. */
const ACCOUNT = "an-account";

interface Options {
  files?: Record<string, unknown>;
  storage?: Storage;
  extension?: boolean;
  /** As in Pi Roam, where an update replaces the extension in a process that goes on. */
  updates?: boolean;
  /** What another plugin says after a rewind; only with `updates`. */
  rewound?: HarnessHost["rewound"];
  /**
   * The account the app lists the model under, as Pi Roam does (its reference names the provider's
   * own id, the composed model names the account, a reply names the kind); undefined: no account,
   * the model keeps the provider's own name. Replies say "faux".
   */
  account?: string;
  /** When the app's process started: the restart an idle wake is taken up after. */
  startedAt?: number;
  /** The prompt cache's last warm touch, in an app whose warming goes on over a restart: this chat's model unless said. */
  touch?: {
    readonly at: number;
    readonly ttlMs?: number;
    readonly provider?: string;
    readonly model?: string;
  };
}

async function open({
  files = {},
  storage,
  extension = true,
  updates = false,
  rewound,
  account,
  startedAt,
  touch,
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
    account === undefined
      ? provider
      : {
          ...provider,
          id: account,
          getModels: () =>
            provider.getModels().map((m) => ({ ...m, provider: account })),
        },
  );
  // PI ROAM'S OWN NAMES, and its own adapter between them: a session's model reference holds the
  // provider's id (a thing's id, roam-accounts.ts) while the models are registered under the account
  // a person reads, so the app resolves one to the other on every lookup. The test resolves them the
  // same way and invents no third name.
  const modelsOf = new Proxy(models, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      if (name === "getModel" || name === "getModelOfType")
        return (id: string, ...rest: unknown[]) =>
          (value as (...args: unknown[]) => unknown).call(
            target,
            id === PROVIDER ? (account ?? provider.id) : id,
            ...rest,
          );
      return (value as (...args: unknown[]) => unknown).bind(target);
    },
  }) as typeof models;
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
        ...(account === undefined
          ? {}
          : {
              accountOf: (id: string) =>
                id === PROVIDER ? account : undefined,
            }),
        notify: (_id, text) => notices.push(text),
        log: (text) => logs.push(text),
        ...(startedAt === undefined ? {} : { processStartedAt: startedAt }),
        ...(touch === undefined
          ? {}
          : {
              cacheTouchedAt: async () => ({
                // What pc-cache-warming writes: the provider as the request's model names it, which
                // is the reference's own key.
                provider: PROVIDER,
                model: faux.getModel().id,
                ttlMs: 5 * 60_000,
                ...touch,
              }),
            }),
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
      models: modelsOf,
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
    // The reference names the provider's own id, as Pi Roam's does, whatever the composed model's
    // provider says.
    agent: { model: { provider: PROVIDER, modelId: model.id } },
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

  for (const account of [undefined, ACCOUNT]) {
    const under = account ? ", listed under an account" : "";
    it(`rewinds by itself when the context is too long${under}`, async () => {
      const { root, script, requests, logs } = await open({
        files: { "tree-navigator.json": { rewindHintReserveTokens: 20_000 } },
        account,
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

  /**
   * A later process takes up the stored idle wake of `closedWhileIdle`: how long
   * ago the reply was, and — when the app keeps a chat's cache warm over a
   * restart — when its entry was last answered from and how long it lives.
   */
  async function restarted({
    replyAgo,
    startedAgo,
    touchAgo,
    ttlMs = 5 * 60_000,
    touchProvider,
    touchModel,
  }: {
    replyAgo: number;
    startedAgo?: number;
    touchAgo?: number;
    ttlMs?: number;
    touchProvider?: string;
    touchModel?: string;
  }) {
    const { storage, files } = await closedWhileIdle(Date.now() - replyAgo);
    return {
      storage,
      files,
      chat: await open({
        storage,
        files,
        updates: true,
        ...(startedAgo === undefined
          ? {}
          : { startedAt: Date.now() - startedAgo }),
        ...(touchAgo === undefined
          ? {}
          : {
              touch: {
                at: Date.now() - touchAgo,
                ttlMs,
                ...(touchProvider === undefined
                  ? {}
                  : { provider: touchProvider }),
                ...(touchModel === undefined ? {} : { model: touchModel }),
              },
            }),
      }),
    };
  }

  /** The rewind the taken-up wake starts: its call, its summary, and the turn after it. */
  function scriptRewind(chat: Opened) {
    chat.script(
      rewind("work-start"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("waiting for you"),
    );
  }

  async function rewound(chat: Opened) {
    scriptRewind(chat);
    await until(() => chat.faux.getPendingResponseCount() === 0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(chat.logs, []);
    assert.equal(chat.requests.length, 3);
    assert.ok(!textOf(chat.requests.at(-1) ?? []).includes("filler"));
  }

  async function left(chat: Opened) {
    await until(() => chat.notices.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(chat.logs, []);
    assert.equal(chat.requests.length, 0);
    assert.match(chat.notices[0] ?? "", /no rewind after 3s idle/);
  }

  // (a) Away over the wake and back long before it: the touch says the entry is
  // alive, so the wake is taken up although this process started long after the
  // reply — the case the process clock got wrong.
  it("takes up a wake whose due moment fell inside a restart", async () => {
    const { chat } = await restarted({
      replyAgo: 30 * 60_000,
      startedAgo: 19 * 60_000,
      touchAgo: 30_000,
    });
    await rewound(chat);
  });

  // (b) Back a minute after the wake was due, the entry refreshed just before the
  // restart: a minute of lateness is not the cache's death.
  it("takes up a wake a minute late its cache outlived", async () => {
    const { chat } = await restarted({
      replyAgo: 31 * 60_000,
      startedAgo: 0,
      touchAgo: 3.5 * 60_000,
    });
    await rewound(chat);
  });

  // (c) Seven minutes away on a five-minute entry: nothing refreshed it since, so
  // the wake would pay for the whole prompt instead of saving it.
  it("skips a wake whose cache died in the restart", async () => {
    const { chat } = await restarted({
      replyAgo: 32 * 60_000,
      startedAgo: 0,
      touchAgo: 7 * 60_000,
    });
    await left(chat);
  });

  // (d) Two restarts: the one in between comes and goes before the wake is due,
  // so its stored task sleeps on, and the touch the last one left is the one read.
  it("reads the touch a second restart left", async () => {
    const { storage, files, chat } = await restarted({
      replyAgo: 21 * 60_000,
      startedAgo: 10 * 60_000,
      touchAgo: 11 * 60_000,
    });
    await chat.close();
    const again = await open({
      storage,
      files,
      updates: true,
      startedAt: Date.now() - 60_000,
      touch: { at: Date.now() - 30_000, ttlMs: 5 * 60_000 },
    });
    await rewound(again);
  });

  // (g) The record names another provider's or another model's entry, or a name
  // that provider is known by but is not the entry's key: that is not the cache
  // this wake would send, so today's rule counts and it is cold. The account and
  // the kind are the two names the first draft compared against, and a record
  // naming either was taken - which no record the warming writes ever was.
  it("ignores a warming record of another provider", async () => {
    const { chat } = await restarted({
      replyAgo: 30 * 60_000,
      startedAgo: 19 * 60_000,
      touchAgo: 30_000,
      touchProvider: "another-provider",
    });
    await left(chat);
  });

  it("ignores a warming record of another model", async () => {
    const { chat } = await restarted({
      replyAgo: 30 * 60_000,
      startedAgo: 19 * 60_000,
      touchAgo: 30_000,
      touchModel: "another-model",
    });
    await left(chat);
  });

  // The names a provider has BESIDES the one its model reference holds are not
  // the entry's key, and a record naming one is no touch: the account a person
  // reads (two accounts of one provider are two providers in Pi Roam, and a
  // cache belongs to one) and the kind of provider a reply carries.
  it("ignores a warming record naming the account instead of the provider", async () => {
    const { chat } = await restarted({
      replyAgo: 30 * 60_000,
      startedAgo: 19 * 60_000,
      touchAgo: 30_000,
      touchProvider: ACCOUNT,
    });
    await left(chat);
  });

  it("ignores a warming record naming the kind of provider", async () => {
    const { chat } = await restarted({
      replyAgo: 30 * 60_000,
      startedAgo: 19 * 60_000,
      touchAgo: 30_000,
      touchProvider: "faux",
    });
    await left(chat);
  });

  // (e) An update that replaces this code in a process that goes on: its refreshes
  // never stopped, and the wake goes out as it always did.
  it("takes up the wake after a plugin update in the same process", async () => {
    const { chat } = await restarted({
      replyAgo: 2_000,
      startedAgo: 45 * 60_000,
    });
    await rewound(chat);
  });

  // (f) No warming across the restart: today's rule, and it is cold.
  it("skips the wake when no warming outlived the restart", async () => {
    const { chat } = await restarted({
      replyAgo: 30 * 60_000,
      startedAgo: 19 * 60_000,
    });
    await left(chat);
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

  /**
   * The warm touch of a cache kept warm over a restart decides, and the process
   * clock does not: a wake whose due moment fell inside the downtime is taken up
   * when the entry is still alive, however long ago this process started. Without
   * a touch, the rule from before counts.
   */
  it("decides a wake after a restart by the cache's last warm touch", () => {
    const minute = 60_000;
    // Reply at 0, wake due at 30, an entry of five minutes.
    const facts = { now: 30 * minute, due: 30 * minute, repliedAt: 0 };
    const lifetimeMs = 5 * minute;
    const cold = (more = {}) =>
      cacheExpired({
        ...facts,
        lifetimeMs,
        processStartedAt: -10 * minute,
        ...more,
      });
    // (a) Restart at minute 10, back at 11, a refresh at 29.5: the restart says
    // nothing, the touch does, and the wake goes out.
    assert.equal(
      cold({ processStartedAt: 11 * minute, touchedAt: 29.5 * minute }),
      false,
    );
    // (b) Back at 31 with the last touch at 27.5: one minute late, still warm.
    assert.equal(
      cold({
        now: 31 * minute,
        processStartedAt: 31 * minute,
        touchedAt: 27.5 * minute,
      }),
      false,
    );
    // (c) Gone seven minutes on a five-minute entry: the last touch is older
    // than the entry's life, so nothing refreshes it any more.
    assert.equal(
      cold({
        now: 32 * minute,
        processStartedAt: 32 * minute,
        touchedAt: 25 * minute,
      }),
      true,
    );
    // (d) Two restarts, the touch written after the second.
    assert.equal(
      cold({ processStartedAt: 21 * minute, touchedAt: 29.5 * minute }),
      false,
    );
    // (e) A plugin update in the same process: as before, and the touch agrees.
    assert.equal(cold({ processStartedAt: -10 * minute }), false);
    assert.equal(
      cold({ processStartedAt: -10 * minute, touchedAt: 29.5 * minute }),
      false,
    );
    // (f) Warming switched off, a dated restart: today's rule, and it is cold.
    assert.equal(cold({ processStartedAt: 11 * minute }), true);
    // A late wake with no touch is still cold, a minute past its due.
    assert.equal(
      cold({ now: 32 * minute, processStartedAt: -10 * minute }),
      true,
    );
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
