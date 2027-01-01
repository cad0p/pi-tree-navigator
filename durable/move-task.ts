/**
 * A move with a summary, as a stored task of its chat.
 *
 * As in the CLI, a message sent while the summary is written waits, and is sent
 * when that ends: from the new place, or from where the chat still is when the
 * summary failed or was cancelled. pi-durable keeps messages in a chat's inbox,
 * but only while the chat has a run (`pi.live.run`); Pi Roam draws that inbox
 * with Edit and Cancel. So the task holds the run for as long as it lives, as
 * the tasks after an answer do, and lets it go at its end. pi-durable lets go of
 * the runs of its own tasks only: every end of this one goes through `letGo`.
 */
import type { Context } from "@earendil-works/chord/context";
import type {
  AnyTask,
  Conversation,
  ConversationId,
  Harness,
  HookApi,
  InboxDoc,
  LiveDoc,
  Task,
  TaskId,
  TaskRuntime,
  Tx,
} from "@earendil-works/pi-durable";
import type { MoveAnswer } from "./chat.ts";
import type { EntryWriter, MoveOrder } from "./host.ts";
import { KINDS } from "./mirror.ts";
import { writerOf } from "./writer.ts";

export const MOVE_KIND = "tree.move-summary";
/** pi-durable gives a task up at 5 restarts in a row and lets nothing go. */
const MAX_RESTARTS = 3;

/** pi-durable's own documents, from the app: this file can't import them. */
export interface RunDocs {
  readonly live: typeof LiveDoc;
  readonly inbox: typeof InboxDoc;
}

type Input = {
  readonly id: string;
  readonly instructions: string | null;
  /** What already waited when the move began. */
  readonly queued: readonly number[];
};
type State =
  | { phase: "summarize" }
  | { phase: "release"; readonly answer: MoveAnswer };
export type MoveTask = Task<Input, State, MoveAnswer, object>;
type Runtime = TaskRuntime<Input, State, MoveAnswer, object>;
type Running = {
  readonly input: Input;
  readonly state: { readonly checkpoint: State };
};

/** What the chat needs of the task it summarizes in. */
export interface MoveHold {
  readonly signal: AbortSignal;
  /**
   * Write the move and that it ended with `answer`, in one commit; false and
   * nothing written when an entry came after `last`.
   */
  commitAfter(
    last: number,
    change: (tx: EntryWriter) => Promise<void>,
    answer: MoveAnswer,
  ): Promise<boolean>;
}

/** Let the chat's run go, if `task` holds it. */
async function letGo(
  tx: Tx,
  docs: RunDocs,
  chat: ConversationId,
  task: TaskId,
): Promise<void> {
  const live = await tx.doc(docs.live, chat);
  if (live.run?.taskId === task) delete live.run;
}

/**
 * Send what waits in the inbox of a chat whose move has just ended. What an
 * agent sent before the move (`queued`; without it, all of it) starts no run of
 * its own: the person may be writing meanwhile. It goes with the next input.
 */
export async function sendWaiting(
  tx: Tx,
  docs: RunDocs,
  chat: Pick<Conversation, "id" | "admit">,
  { moved, queued }: { moved: boolean; queued?: readonly number[] },
): Promise<void> {
  const live = await tx.doc(docs.live, chat.id);
  // A run takes it along.
  if (live.run) return;
  const { items } = await tx.doc(docs.inbox, chat.id);
  const send = items.some(
    (item) =>
      item.mode !== "write" &&
      // Pi Roam keeps over a stop what an agent sent, not what a person did.
      (item.onAbort !== "keep" ||
        (queued && !queued.includes(item.id as unknown as number))),
  );
  // The next run would begin where the failed one did: on the branch left, or
  // before a message that is a new question.
  if (moved || send) delete live.runFailure;
  if (send) await chat.admit(tx, { type: "continue" });
}

export function createMoveTask(options: {
  readonly docs: RunDocs;
  /** Summarize and move; `hold.commitAfter` has stored a "moved". */
  move(
    chat: number,
    cwd: string | undefined,
    order: MoveOrder,
    hold: MoveHold,
  ): Promise<MoveAnswer>;
  /** The models of the task, which the summary's request needs. */
  models(models: HookApi["models"]): void;
  /** The move has ended. */
  ended(chat: number): void;
  log(text: string): void;
}): MoveTask & AnyTask {
  const { docs } = options;
  /** End the task: in one commit the chat comes free and what waits is sent. */
  const endWith = async (
    outcome:
      | { status: "completed"; result: MoveAnswer }
      | { status: "aborted" },
    waiting: { moved: boolean; queued?: readonly number[] },
    runtime: Runtime,
    context: Context,
  ) => {
    const chat = runtime.conversationId;
    const handle = await runtime.conversation(chat, context);
    const end = (send: boolean) =>
      runtime.commit(async (tx) => {
        await letGo(tx, docs, chat, runtime.taskId);
        if (send && handle) await sendWaiting(tx, docs, handle, waiting);
        return { status: "terminal", outcome };
      }, context);
    try {
      await end(true);
    } catch (error) {
      runtime.signal.throwIfAborted();
      // The chat must come free whatever keeps the message from going.
      options.log(`navigate_tree: what waited was not sent: ${String(error)}`);
      await end(false);
    }
    options.ended(chat as unknown as number);
  };
  const finish = (
    { input, state }: Running,
    runtime: Runtime,
    context: Context,
    stopped = false,
  ) => {
    const { answer } = state.checkpoint as State & { phase: "release" };
    return endWith(
      { status: "completed", result: answer },
      {
        moved: answer.kind === "moved" || answer.kind === "already",
        // After a Stop an agent's report starts nothing.
        ...(stopped ? {} : { queued: input.queued }),
      },
      runtime,
      context,
    );
  };
  const definition = {
    name: MOVE_KIND,
    version: 1,
    initial: (): State => ({ phase: "summarize" }),
    phases: {
      async summarize(
        task: { readonly input: Input; readonly restarts?: number },
        runtime: Runtime,
        context: Context,
      ) {
        options.models(runtime.models);
        const { id, instructions } = task.input;
        const release = (answer: MoveAnswer) => ({
          status: "running" as const,
          checkpoint: { phase: "release" as const, answer },
        });
        let stored = false;
        let answer: MoveAnswer;
        try {
          if ((task.restarts ?? 0) >= MAX_RESTARTS) {
            throw new Error("the app restarted too often meanwhile");
          }
          const { cwd } = await runtime.agent(context);
          answer = await options.move(
            runtime.conversationId as unknown as number,
            cwd,
            { id, ...(instructions ? { instructions } : {}) },
            {
              signal: runtime.signal,
              async commitAfter(last, change, moved) {
                let written = false;
                await runtime.commit(async (tx) => {
                  const newest = await tx.latestEntryId(runtime.conversationId);
                  if ((newest as unknown as number) > last) return undefined;
                  await change(writerOf(tx));
                  written = true;
                  return release(moved);
                }, context);
                stored = written;
                return stored;
              },
            },
          );
        } catch (error) {
          answer = {
            kind: "failed",
            error: error instanceof Error ? error.message : String(error),
          };
        }
        if (stored) return;
        // Stopped, or the app closes: `abort` ends it, or the next start does.
        runtime.signal.throwIfAborted();
        const failed = answer.kind === "failed" ? answer.error : undefined;
        await runtime.commit(async (tx) => {
          // Above the message that goes out next, as in the CLI.
          if (failed !== undefined) {
            await writerOf(tx).appendEntry(
              runtime.conversationId as unknown as number,
              {
                kind: KINDS.notice,
                data: {
                  line: {
                    text: `Summarizing failed: ${failed}`,
                    level: "error",
                  },
                },
              },
            );
          }
          return release(answer);
        }, context);
      },
      release: (task: Running, runtime: Runtime, context: Context) =>
        finish(task, runtime, context),
    },
    async abort(task: Running, runtime: Runtime, context: Context) {
      // Too late: the move is written.
      if (task.state.checkpoint.phase === "release") {
        return finish(task, runtime, context, true);
      }
      // Cancel sends the person's messages; Stop has taken them back already.
      return endWith({ status: "aborted" }, { moved: false }, runtime, context);
    },
  };
  return { definition } as unknown as MoveTask & AnyTask;
}

/** Start a move in a chat without a run; undefined when it has one. */
export async function startMove(
  tx: Tx,
  docs: RunDocs,
  chat: ConversationId,
  task: MoveTask,
  { id, instructions }: MoveOrder,
): Promise<number | undefined> {
  const live = await tx.doc(docs.live, chat);
  if (live.run) return undefined;
  const { items } = await tx.doc(docs.inbox, chat);
  const queued = items.map((item) => item.id as unknown as number);
  const taskId = await tx.createTask(
    task,
    { id, instructions: instructions ?? null, queued },
    { ownership: { kind: "conversation" }, conversationId: chat },
  );
  live.run = { taskId, inputs: [], turns: 0 };
  return taskId as unknown as number;
}

/**
 * Free a chat whose move pi-durable itself has ended (a fault, a definition
 * that was away), which leaves the run held for ever, and send what waits.
 */
export async function freeChat(
  harness: Harness,
  docs: RunDocs,
  chat: ConversationId,
  { context, log }: { context: Context; log(text: string): void },
): Promise<void> {
  const held = (await harness.snapshot(docs.live, chat, context))?.run?.taskId;
  if (held === undefined) return;
  const task = await harness.commit((tx) => tx.task(held), context);
  if (task?.kind !== MOVE_KIND || task.state.status !== "terminal") return;
  const handle = await harness.conversation(chat, context);
  const free = (send: boolean) =>
    harness.commit(async (tx) => {
      const live = await tx.doc(docs.live, chat);
      if (live.run?.taskId !== held) return;
      await letGo(tx, docs, chat, held);
      if (send && handle) await sendWaiting(tx, docs, handle, { moved: false });
    }, context);
  try {
    await free(true);
  } catch (error) {
    // The chat must come free whatever keeps the message from going.
    log(`navigate_tree: what waited was not sent: ${String(error)}`);
    await free(false);
  }
}
