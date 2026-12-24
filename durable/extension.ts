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
import { Chat, type ChatKit, type TaskDoor } from "./chat.ts";
import {
  allEntries,
  createTreeHost,
  type HarnessHost,
  modelOf,
  writerOf,
} from "./harness.ts";

export const EXTENSION_NAME = "pi-tree-navigator";
/** A chat nobody used for this long is dropped, and replayed when needed. */
const FORGET_MS = 2 * 60 * 60_000;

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
    abort: (_task: unknown, runtime: Runtime, context: Context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        context,
      ),
  },
} satisfies AnyTask;

/** pi-durable hands a hook its task's whole runtime; HookApi is what it promises. */
type Runtime = HookApi & {
  commit<T>(
    change: (tx: Tx) => T | Promise<T>,
    context: Context,
    options?: CommitOptions,
  ): Promise<T>;
};

export function createTreeExtension(app: HarnessHost, kit: ChatKit): Extension {
  let models: HookApi["models"] | undefined;
  const host = createTreeHost(app, () => models);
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
    const door: TaskDoor = {
      entries: (after) =>
        allEntries(after, (query, limit, cursor) =>
          api.entries(query, limit, cursor, context),
        ),
      commit: (change) =>
        runtime.commit((tx) => change(writerOf(tx)), context),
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
    async beforeRequest(_request, api, context) {
      const { chat, door, agent } = await enter(api, context);
      const messages = await chat.beforeRequest(
        door,
        [...agent.tools, ...agent.callable].map(({ name }) => name),
      );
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
      };
    },
  };

  return {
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
    tasks: [END_RUN],
  };
}
