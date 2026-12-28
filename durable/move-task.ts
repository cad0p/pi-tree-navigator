/**
 * A move with a summary, as a stored task of its chat.
 *
 * In pi's CLI a message sent while the summary is written waits, and is sent
 * from the new place. pi-durable keeps messages in a chat's inbox, but only
 * while the chat has a run (`pi.live.run`); Pi Roam draws that inbox with Edit
 * and Cancel. So the task holds the run for as long as it lives, as the tasks
 * after an answer do, and lets it go at its end. pi-durable lets go of the runs
 * of its own tasks only: every end of this one goes through `letGo`.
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
 * Send what waits in the inbox of a chat that has just moved. What an agent
 * sent before the move (`queued`; without it, all of it) starts no run of its
 * own: the person may be writing at the new place. It goes with the next input.
 */
export async function sendWaiting(
  tx: Tx,
  docs: RunDocs,
  chat: Pick<Conversation, "id" | "admit">,
  queued?: readonly number[],
): Promise<void> {
  const live = await tx.doc(docs.live, chat.id);
  // A run takes it along.
  if (live.run) return;
  // The next run would begin where the failed one did, on the branch left.
  delete live.runFailure;
  const { items } = await tx.doc(docs.inbox, chat.id);
  const send = items.some(
    (item) =>
      item.mode !== "write" &&
      // Pi Roam keeps over a stop what an agent sent, not what a person did.
      (item.onAbort !== "keep" ||
        (queued && !queued.includes(item.id as unknown as number))),
  );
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
  ended(chat: number, answer: MoveAnswer): void;
}): MoveTask & AnyTask {
  const { docs } = options;
  const finish = async (
    { input, state }: Running,
    runtime: Runtime,
    context: Context,
  ) => {
    const { answer } = state.checkpoint as State & { phase: "release" };
    const chat = runtime.conversationId;
    const moved = answer.kind === "moved" || answer.kind === "already";
    const handle = await runtime.conversation(chat, context);
    const end = (send: boolean) =>
      runtime.commit(async (tx) => {
        await letGo(tx, docs, chat, runtime.taskId);
        // As in pi's CLI, what waits is sent only when the chat has moved.
        // Otherwise it stays in the inbox: the next move sends it, or the
        // next input takes it along.
        if (send && handle) await sendWaiting(tx, docs, handle, input.queued);
        return {
          status: "terminal",
          outcome: { status: "completed", result: answer },
        };
      }, context);
    try {
      await end(moved);
    } catch (error) {
      runtime.signal.throwIfAborted();
      if (!moved) throw error;
      // The chat must come free whatever keeps the message from going.
      await end(false);
    }
    options.ended(chat as unknown as number, answer);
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
        await runtime.commit(() => release(answer), context);
      },
      release: finish,
    },
    async abort(task: Running, runtime: Runtime, context: Context) {
      // Too late: the move is written.
      if (task.state.checkpoint.phase === "release") {
        return finish(task, runtime, context);
      }
      await runtime.commit(async (tx) => {
        await letGo(tx, docs, runtime.conversationId, runtime.taskId);
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
      options.ended(runtime.conversationId as unknown as number, {
        kind: "cancelled",
      });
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
 * that was away), which leaves the run held for ever.
 */
export async function freeChat(
  harness: Harness,
  docs: RunDocs,
  chat: ConversationId,
  context: Context,
): Promise<void> {
  const held = (await harness.snapshot(docs.live, chat, context))?.run?.taskId;
  if (held === undefined) return;
  const task = await harness.commit((tx) => tx.task(held), context);
  if (task?.kind !== MOVE_KIND || task.state.status !== "terminal") return;
  await harness.commit((tx) => letGo(tx, docs, chat, held), context);
}
