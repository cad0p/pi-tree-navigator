/**
 * The pi-durable extension: pi-durable's hooks, the tool and the prompt section,
 * each handed to the chat it belongs to (chat.ts).
 *
 * It imports nothing of pi-durable at run time, so one file serves bb, whose
 * extensions cannot reach the package, and Pi Roam.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type {
  AnyTask,
  CommitOptions,
  ContextView,
  ConversationId,
  EntryId,
  Extension,
  GenerationHooks,
  HookApi,
  PromptInput,
  RunEnd,
  RunEndApi,
  ToolExecutionApi,
  ToolHooks,
  ToolRegistration,
  Tx,
} from "@earendil-works/pi-durable";
import { ANCHOR_MANDATE } from "../extensions/navigate-tree/core.ts";
import { Chat, type ChatKit, type RequestDoor } from "./chat.ts";
import {
  allEntries,
  createTreeHost,
  type HarnessHost,
  IDLE_WAKE_KIND,
  type IdleWake,
  modelOf,
} from "./harness.ts";
import type { NativeView } from "./mirror.ts";
import { createMoveTask, freeChat, type RunDocs } from "./move-task.ts";
import { writerOf } from "./writer.ts";

export const EXTENSION_NAME = "pi-tree-navigator";
/** pi-durable's ROOT_CONVERSATION_ID: this file can't import it. */
const ROOT = 1 as unknown as ConversationId;
/** A chat nobody used for this long is dropped, and replayed when needed. */
const FORGET_MS = 2 * 60 * 60_000;

/** The idle task's record, as far as it is read. */
interface Sleeper {
  readonly input: { readonly due: number };
}

const sleepUntil = (due: number) => ({
  status: "sleeping",
  until: due,
  checkpoint: { phase: "wake", due },
});

const endAborted = (_task: unknown, runtime: Runtime, context: Context) =>
  runtime.commit(
    () => ({ status: "terminal", outcome: { status: "aborted" } }),
    context,
  );

/**
 * Ends a run after a tool round. pi-durable takes that decision from a task a
 * hook asks for, so this task only answers it.
 */
const END_RUN = {
  definition: {
    name: "tree.end-run",
    version: 1,
    initial: () => ({ phase: "end" }),
    phases: {
      end: (_task: unknown, runtime: Runtime, context: Context) =>
        runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "completed", result: { terminate: true } },
          }),
          context,
        ),
    },
    abort: endAborted,
  },
} satisfies AnyTask;

/** pi-durable hands a hook its task's whole runtime; HookApi is what it promises. */
type Runtime = HookApi & {
  commit<T>(
    change: (tx: Tx) => T | Promise<T>,
    context: Context,
    options?: CommitOptions,
  ): Promise<T>;
  context(
    id: ConversationId,
    context: Context,
    options?: { readonly at: EntryId },
  ): Promise<ContextView>;
};

/** The extension, and its chats for a person who looks at the tree. */
export interface Tree {
  readonly extension: Extension;
  /** The chat, or undefined when the harness has no such conversation. */
  open(id: number): Promise<Chat | undefined>;
  /** Free the chats whose move ended while this extension was away. */
  heal(): Promise<void>;
  /** A plugin update replaces this one in a process that goes on: its timers stop. */
  close(): void;
}

export function createTreeExtension(app: HarnessHost, kit: ChatKit): Extension {
  return createTree(app, kit).extension;
}

export function createTree(
  app: HarnessHost & {
    /** A chat's tree has other rows now, or will have at the next look. */
    changed?(id: number): void;
    /** pi-durable's documents, in an app where a person moves in the tree. */
    readonly docs?: RunDocs;
  },
  kit: ChatKit,
): Tree {
  let models: HookApi["models"] | undefined;
  /** Sleeps until the idle rewind is due. The sleep is stored, so it survives a restart. */
  const idleWake = {
    definition: {
      name: IDLE_WAKE_KIND,
      version: 1,
      initial: () => ({ phase: "sleep" }),
      phases: {
        sleep: (task: Sleeper, runtime: Runtime, context: Context) =>
          runtime.commit(() => sleepUntil(task.input.due), context),
        wake: async (_task: Sleeper, runtime: Runtime, context: Context) => {
          models = runtime.models;
          const { cwd } = await runtime.agent(context);
          const id = runtime.conversationId as unknown as number;
          const next = await chatOf(id, cwd).wake();
          await runtime.commit(
            () =>
              next === undefined
                ? {
                    status: "terminal",
                    outcome: { status: "completed", result: null },
                  }
                : sleepUntil(next),
            context,
          );
        },
      },
      abort: endAborted,
    },
  } as unknown as IdleWake;
  const { docs } = app;
  const moves = docs && {
    docs,
    task: createMoveTask({
      docs,
      models: (now) => {
        models = now;
      },
      move: (id, cwd, order, hold) => {
        app.changed?.(id);
        return chatOf(id, cwd).summarizeAndGo(order, hold);
      },
      ended: (id, answer) => {
        if (answer.kind === "failed") {
          app.notify(id, `Summarizing failed: ${answer.error}`, "error");
        }
        app.changed?.(id);
      },
    }),
  };
  const host = createTreeHost(app, () => models, idleWake, moves);
  const chats = new Map<number, Chat>();

  const forget = () => {
    for (const [id, chat] of chats) {
      if (chat.idle && Date.now() - chat.lastUsed > FORGET_MS) {
        chats.delete(id);
        void chat.close();
      }
    }
  };
  const chatOf = (id: number, cwd: string | undefined): Chat => {
    const known = chats.get(id);
    if (known) return known;
    forget();
    const chat = new Chat(host, kit, id, cwd ?? app.agentDir);
    chats.set(id, chat);
    return chat;
  };

  /** The chat of a hook, and its way in through the hook's own task. */
  const enter = async (api: HookApi, context: Context) => {
    models = api.models;
    const runtime = api as Runtime;
    const agent = await api.agent(context);
    const door: RequestDoor = {
      read: async (at) =>
        (await (at === undefined
          ? runtime.context(api.conversationId, context)
          : runtime.context(api.conversationId, context, {
              at: at as unknown as EntryId,
            }))) as unknown as NativeView,
      entries: (after) =>
        allEntries(after, (query, limit, cursor) =>
          api.entries(query, limit, cursor, context),
        ),
      commit: (change) => runtime.commit((tx) => change(writerOf(tx)), context),
      model: async () => modelOf(app, api.models, agent),
      signal: context.abortSignal,
    };
    const id = api.conversationId as unknown as number;
    return { chat: chatOf(id, agent.cwd), door, agent };
  };

  const definition = new Chat(host, kit, 0, app.agentDir).tool;
  const section = [ANCHOR_MANDATE, ...(definition.promptGuidelines ?? [])].join(
    "\n",
  );

  const tool = {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    executionMode: "sequential",
    execute: async (args: unknown, api: ToolExecutionApi, context: Context) => {
      models = api.models;
      const agent = await api.agent(context);
      const id = api.conversationId;
      const { content, details } = await chatOf(
        id as unknown as number,
        agent.cwd,
      ).execute(api.callId, args, {
        entries: (after) =>
          api.commit(
            (tx) =>
              allEntries(after, (query, limit, cursor) =>
                tx.scanEntries({ conversationId: id, ...query }, limit, cursor),
              ),
            context,
          ),
        commit: (change) => api.commit((tx) => change(writerOf(tx)), context),
        model: async () => modelOf(app, api.models, agent),
        signal: context.abortSignal,
      });
      return {
        output: content.map(({ text }) => ({ type: "text" as const, text })),
        details: JSON.parse(JSON.stringify(details ?? null)),
        // pi's core marks a refusal in the details, and pi reads it there.
        isError: (details as { refusal?: unknown } | null)?.refusal === true,
      };
    },
  } as unknown as ToolRegistration;

  const generation: Partial<GenerationHooks> = {
    async beforeRequest(request, api, context) {
      const { chat, door, agent } = await enter(api, context);
      const messages = await chat.beforeRequest(
        door,
        [...agent.tools, ...agent.callable].map(({ name }) => name),
        request.messages,
      );
      app.changed?.(chat.id);
      return messages && { messages };
    },
    async beforeProviderRequest({ payload }, api, context) {
      const { chat } = await enter(api, context);
      const changed = await chat.beforeProviderRequest(payload);
      return changed === undefined ? undefined : { payload: changed };
    },
    async afterResponse(message, api, context) {
      const { chat, door } = await enter(api, context);
      await chat.afterResponse(message as Message, door);
    },
    async afterTools(assistant, results, api, context) {
      const { chat, door } = await enter(api, context);
      const end = await chat.afterTools(
        assistant as unknown as number,
        results as readonly unknown[] as readonly number[],
        door,
      );
      return end ? { tasks: [{ task: END_RUN, input: null }] } : undefined;
    },
    async onRunEnd(end: RunEnd, api: RunEndApi) {
      const chat = chats.get(api.conversationId as unknown as number);
      const unanswered = end.kind === "unanswered" ? end.reason : undefined;
      const aborted =
        unanswered === "aborted" ||
        unanswered === "reset" ||
        (end.kind === "answered" && end.cut === "aborted");
      await chat?.runEnded(aborted, unanswered !== undefined && !aborted);
      app.changed?.(api.conversationId as unknown as number);
    },
  };

  const calls: Partial<ToolHooks> = {
    async beforeTool(call, api, context) {
      const { chat } = await enter(api, context);
      const reason = await chat.beforeTool(call);
      return reason === undefined ? undefined : { block: reason };
    },
    async afterTool(call, result, api, context) {
      const { chat } = await enter(api, context);
      const change = await chat.afterTool(call, result);
      if (!change) return undefined;
      if (change.text === undefined) {
        return { ...result, isError: change.isError };
      }
      return {
        output: [{ type: "text", text: change.text }],
        isError: change.isError,
        // A script gets a refused call's error line, never its output.
        ...(change.isError && call.parent
          ? {
              diagnostics: [
                {
                  severity: "error" as const,
                  code: "tool_error",
                  message: change.text,
                },
              ],
            }
          : {}),
      };
    },
  };

  const extension: Extension = {
    name: EXTENSION_NAME,
    tools: [tool],
    sections: [
      {
        key: "tree_navigator",
        render: ({ agent }: PromptInput) =>
          [...agent.tools, ...agent.callable].some(
            ({ name }) => name === definition.name,
          )
            ? section
            : undefined,
      },
    ],
    hooks: [
      { task: "pi.generation", handlers: generation },
      { task: "pi.tool", handlers: calls },
    ],
    tasks: [END_RUN, idleWake, ...(moves ? [moves.task] : [])],
  };
  return {
    extension,
    async open(id) {
      const harness = app.harness();
      const chat = await harness?.conversation(
        id as ConversationId,
        app.context,
      );
      if (!harness || !chat) return undefined;
      if (docs) await freeChat(harness, docs, chat.id, app.context);
      return chatOf(id, (await chat.agent(app.context)).cwd);
    },
    close() {
      for (const chat of chats.values()) chat.retire();
    },
    async heal() {
      const harness = app.harness();
      if (!harness || !docs) return;
      const { submissions } = await harness.inspect(app.context);
      const ids = [ROOT, ...submissions.map((each) => each.conversationId)];
      for (const id of new Set(ids)) {
        if (await harness.conversation(id, app.context)) {
          await freeChat(harness, docs, id, app.context);
        }
      }
    },
  };
}
