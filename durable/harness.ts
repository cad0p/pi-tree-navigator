/**
 * A TreeHost over an open pi-durable Harness, for both apps. What differs
 * between them (settings, account names, how a notice is shown) is in
 * `HarnessHost`; everything here is pi-durable's own API.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type {
  Agent,
  ConversationId,
  EntryId,
  EntryRecord,
  Harness,
  HookApi,
  SubmissionDraft,
  Task,
  TaskId,
  TaskInspection,
  Tx,
} from "@earendil-works/pi-durable";
import type { MoveAnswer } from "./chat.ts";
import type { ChatDoor, ChatModel, TreeHost } from "./host.ts";
import type { NativeEntry } from "./mirror.ts";
import {
  freeChat,
  MOVE_KIND,
  type MoveTask,
  type RunDocs,
  sendWaiting,
  startMove,
} from "./move-task.ts";
import { writerOf } from "./writer.ts";

/** What an app adds to its Harness. */
export interface HarnessHost
  extends Omit<
    TreeHost,
    "chat" | "pendingWork" | "isSubagent" | "isPersonInput"
  > {
  /** The open Harness; undefined before it opens and after it closes. */
  harness(): Harness | undefined;
  /** The context for work outside a task: chord's BACKGROUND_CONTEXT. */
  readonly context: Context;
  /** The person's name of a model provider, where the app stores another. */
  accountOf?(provider: string): string | undefined;
  /** pi-durable's recordUsage(), where the app can reach the package. */
  recordUsage?(
    tx: Tx,
    conversation: ConversationId,
    model: Model<Api>,
    usage: Usage,
  ): Promise<void>;
}

/** pi-durable hands these to its tasks only. */
type Models = Pick<HookApi["models"], "getModel" | "streamSimple">;
type ModelsOf = Pick<HookApi["models"], "getModel">;

/** The kinds a person's message has when it names no author. */
const PERSON_KINDS = new Set(["pi.user", "pc.memberframe.input", "pc.steer"]);

/** Whether a person sent this entry. Pi Roam names an input's author. */
export function isPersonInput({ kind, data }: NativeEntry): boolean {
  const author = (data as { author?: { kind?: unknown } } | undefined)?.author;
  return author ? author.kind === "person" : PERSON_KINDS.has(kind);
}

/** settings.json in `agentDir`; a missing or broken file has no settings. */
export function readSettings(agentDir: string): Record<string, unknown> {
  try {
    const settings = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    );
    return typeof settings === "object" && settings !== null ? settings : {};
  } catch {
    return {};
  }
}

/** The model an agent runs on. */
export function modelOf(
  host: Pick<HarnessHost, "accountOf">,
  models: ModelsOf,
  agent: Pick<Agent, "model">,
): ChatModel | undefined {
  const ref = agent.model;
  const model = ref && models.getModel(ref.provider, ref.modelId);
  return (
    model && {
      model,
      account: host.accountOf?.(ref.provider) ?? model.provider,
    }
  );
}

/** Every page of a chat's entries above `after`, oldest first. */
export async function allEntries(
  after: number,
  page: (
    query: { minEntryId: EntryId; order: "ascending" },
    limit: number,
    cursor: never,
  ) => Promise<{ items: readonly EntryRecord[]; next?: unknown }>,
): Promise<NativeEntry[]> {
  const all: NativeEntry[] = [];
  let cursor: unknown;
  do {
    const { items, next } = await page(
      { minEntryId: (after + 1) as EntryId, order: "ascending" },
      500,
      cursor as never,
    );
    all.push(...(items as readonly unknown[] as NativeEntry[]));
    cursor = next;
  } while (cursor !== undefined);
  return all;
}

/** The stored half of a chat's idle timer; the task is in extension.ts. */
export const IDLE_WAKE_KIND = "tree.idle-wake";
export type IdleWake = Task<
  { due: number },
  { phase: string },
  unknown,
  object
>;

/**
 * Whether the idle rewind waits for this background task. Work under way counts,
 * and so does a sleep until something is signalled: that is how a task waits for
 * an agent. A sleep by the clock is mostly a plugin's own housekeeping, which
 * never starts a turn, and looks the same as a timer that does. So a task that
 * sleeps by the clock and then wakes its chat says so: `wakes: true` in its input.
 */
export function holdsIdleRewind({
  record,
  state: scheduled,
}: Pick<TaskInspection, "record" | "state">): boolean {
  if (!record.background || record.kind === IDLE_WAKE_KIND) return false;
  // Its plugin is gone: it neither works nor ends.
  if (scheduled.kind === "blocked") return false;
  if ((record.input as { wakes?: unknown } | null)?.wakes === true) return true;
  const { state } = record;
  return state.status !== "sleeping" || state.until === undefined;
}

export function createTreeHost(
  app: HarnessHost,
  models: () => Models | undefined,
  idleWake: IdleWake,
  /** In an app where a person moves in the tree. */
  moves?: { readonly task: MoveTask; readonly docs: RunDocs },
): TreeHost {
  const { context } = app;
  return {
    agentDir: app.agentDir,
    settings: () => app.settings(),
    readEnv: (name) => app.readEnv(name),
    processStartedAt: app.processStartedAt,
    aliases: () => app.aliases?.() ?? {},
    said: (input, content) => app.said?.(input, content),
    isPersonInput,
    folderFile: async (id, name) => app.folderFile?.(id, name),
    notify: (id, text, level) => app.notify(id, text, level),
    log: (message) => app.log(message),

    async chat(id): Promise<ChatDoor | undefined> {
      const harness = app.harness();
      const chat = await harness?.conversation(id as ConversationId, context);
      if (!harness || !chat) return undefined;
      const liveTasks = async () =>
        (await harness.inspect(context)).tasks.filter(
          ({ record }) => record.conversationId === chat.id,
        );
      const moveEnd = async (task: number): Promise<MoveAnswer> => {
        const { state } = await harness.waitForTask<MoveAnswer>(
          task as unknown as TaskId<MoveAnswer>,
          context,
        );
        const { outcome } = state;
        if (outcome.status === "completed") return outcome.result;
        if (outcome.status === "aborted") return { kind: "cancelled" };
        if (moves) await freeChat(harness, moves.docs, chat.id, context);
        return {
          kind: "failed",
          error:
            outcome.status === "orphaned"
              ? outcome.reason
              : outcome.error.message,
        };
      };
      return {
        entries: (after) =>
          allEntries(after, (query, limit, cursor) =>
            chat.entries(query, limit, cursor, context),
          ),
        commit: (change) => chat.commit((tx) => change(writerOf(tx)), context),
        commitAfter: (last, change) =>
          chat.commit(async (tx) => {
            const newest = await tx.latestEntryId(chat.id);
            if (newest !== undefined && (newest as unknown as number) > last) {
              return false;
            }
            await change(writerOf(tx));
            return true;
          }, context),
        stream: (model, request, options) => {
          const known = models();
          if (!known) throw new Error("no model is at hand");
          return known.streamSimple(model, request, options);
        },
        async recordUsage(model, usage) {
          await chat.commit(
            (tx) => app.recordUsage?.(tx, chat.id, model, usage),
            context,
          );
        },
        submit: (draft) => chat.submit(draft as SubmissionDraft, context),
        async busy() {
          const { tasks, submissions } = await harness.inspect(context);
          return (
            tasks.some(
              ({ record }) =>
                record.conversationId === chat.id && !record.background,
            ) ||
            submissions.some(
              (s) => s.conversationId === chat.id && s.status === "queued",
            )
          );
        },
        running: async () =>
          (await liveTasks()).some(({ record }) => !record.background),
        async stopCompaction() {
          const live = (await liveTasks()).filter(
            ({ record }) =>
              record.background && record.kind === "pi.compaction",
          );
          for (const { record } of live) {
            await harness.abortTask(record.id, context);
            await harness.waitForTask(record.id, context);
          }
          // One that ended while a move held the chat waits in the inbox, with
          // a summary of what the move leaves.
          const inbox =
            moves &&
            (await harness.snapshot(moves.docs.inbox, chat.id, context));
          for (const item of inbox?.items ?? []) {
            if (item.mode === "write" && item.entry.kind === "pi.compaction") {
              await harness.abortSubmission(item.id, context, chat.id);
            }
          }
          return live.length > 0;
        },
        async moving() {
          const task = (await liveTasks()).find(
            ({ record }) => record.kind === MOVE_KIND,
          )?.record;
          // Cast: the input startMove() gave it.
          const order = task?.input as { id: string } | undefined;
          return (
            task &&
            order && { id: order.id, task: task.id as unknown as number }
          );
        },
        async startMove(order) {
          if (!moves) throw new Error("this app has no session tree");
          const { docs, task } = moves;
          const id = await chat.commit(
            (tx) => startMove(tx, docs, chat.id, task, order),
            context,
          );
          // Nothing else may have asked this harness for progress yet.
          if (id !== undefined) {
            harness.resume();
            // Also without a page that waits: this frees the chat of a move
            // that pi-durable itself ends.
            moveEnd(id).catch(() => {});
          }
          return id;
        },
        moveEnd,
        async cancelMove(task) {
          await harness.abortTask(task as unknown as TaskId, context);
          await harness.waitForTask(task as unknown as TaskId, context);
        },
        async sendWaiting() {
          if (!moves) return;
          await chat.commit((tx) => sendWaiting(tx, moves.docs, chat), context);
        },
        async wakeAt(due) {
          const { tasks } = await harness.inspect(context);
          // One per chat: a live one asks the chat again when it wakes.
          const live = tasks.some(
            ({ record }) =>
              record.conversationId === chat.id &&
              record.kind === IDLE_WAKE_KIND,
          );
          if (live) return;
          await chat.commit(async (tx) => {
            await tx.createTask(
              idleWake,
              { due },
              {
                ownership: { kind: "conversation" },
                conversationId: chat.id,
                background: true,
              },
            );
          }, context);
        },
        async model() {
          const known = models();
          return known && modelOf(app, known, await chat.agent(context));
        },
      };
    },

    /** Timers and agents run as background tasks of the chat they wake. */
    async pendingWork(id) {
      const { tasks } = (await app.harness()?.inspect(context)) ?? {
        tasks: [],
      };
      return tasks
        .filter(
          (task) =>
            (task.record.conversationId as unknown) === id &&
            holdsIdleRewind(task),
        )
        .map(({ record }) => `${record.kind} #${record.id}`);
    },

    /** A subagent's chat is owned by the task that started it. */
    async isSubagent(id) {
      const record = await app
        .harness()
        ?.commit((tx) => tx.conversation(id as ConversationId), context);
      return record?.owner !== undefined;
    },
  };
}
