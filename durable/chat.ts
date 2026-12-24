/**
 * One chat of a pi-durable app, run by the pi CLI extension's core.
 *
 * The core listens to pi's events and calls pi's API. This file sends it the
 * same events, in pi's order, from pi-durable's hooks, and gives it the same
 * API over the mirror (mirror.ts). No rule of the rewind lives here.
 *
 * pi keeps a run going after a reply when a `turn_end` handler says so.
 * pi-durable keeps it going only after a tool round. So when the core will
 * answer a reply (a summary, an overflow), the reply is stored with one hidden
 * call added (`TURN_CALL_PREFIX`), and its round is the turn's end.
 */
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  type BackgroundWorkApi,
  createNavigateTreeCore,
  type NavigateTreeCore,
} from "../extensions/navigate-tree/core.ts";
import type { ChatDoor, ChatModel, EntryWriter, TreeHost } from "./host.ts";
import {
  KINDS,
  Mirror,
  type MirrorCommit,
  type MirrorKit,
  type NativeEntry,
  TURN_CALL_PREFIX,
} from "./mirror.ts";

/** pi's functions a chat needs besides the core's own. */
export interface ChatKit extends MirrorKit {
  orderToolResults(messages: Message[]): Message[];
  contextUsage(sm: SessionManager, model: Model<Api>): ContextUsage | undefined;
  readBackgroundWorkPolicy: BackgroundWorkApi["readBackgroundWorkPolicy"];
}

/** Reads and one commit of the task a hook or a tool runs in. */
export interface TaskDoor {
  entries(after: number): Promise<readonly NativeEntry[]>;
  commit(change: (tx: EntryWriter) => Promise<void>): Promise<unknown>;
  model(): Promise<ChatModel | undefined>;
  readonly signal: AbortSignal | undefined;
}

export interface ToolAnswer {
  readonly content: readonly { type: "text"; text: string }[];
  readonly details: unknown;
}

/** What an app needs of the tool the core registers. */
export interface CoreTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
  readonly promptGuidelines?: readonly string[];
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Result = Record<string, unknown> | undefined;

interface HookCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly parent?: { readonly callId: string };
}

interface OutMessage {
  readonly customType: string;
  readonly content: string;
  readonly display: boolean;
  readonly details?: unknown;
}

const EXCLUDED = new Set(["aborted", "error", "deferred"]);
const ALIAS_MAP_EVENT = "pi-fallback-provider:aliases";
const ALIAS_MAP_REQUEST_EVENT = "pi-fallback-provider:aliases:request";

export class Chat {
  readonly id: number;
  readonly #host: TreeHost;
  readonly #kit: ChatKit;
  readonly #mirror: Mirror;
  readonly #core: NavigateTreeCore;
  readonly #handlers = new Map<string, Handler[]>();
  readonly #bus = new Map<string, ((data: unknown) => void)[]>();
  #tool: { execute: (...args: never[]) => Promise<ToolAnswer> } | undefined;

  #started = false;
  #running = false;
  /** The next run goes on with the last one: pi's agent.continue(). */
  #continuing = false;
  /** An overflow the core gave up on: the next failure stands. */
  #letFail = false;
  #turnIndex = 0;
  /** The newest assistant entry whose turn's end the core has seen. */
  #turnSeen = 0;
  #model: Model<Api> | undefined;
  /** The person's name for the model's provider. */
  #account: string | undefined;
  #signal: AbortSignal | undefined;
  #subagent = false;
  /** Messages the core sent during a turn, placed after it. */
  #steers: OutMessage[] = [];
  /** Calls the core blocked, with whether the run must end there. */
  readonly #blocked = new Map<string, { reason: string; terminate: boolean }>();
  readonly #details = new Map<string, unknown>();
  /** What the idle check may read without waiting. */
  #idle = { pending: 0, busy: false };
  #timers = 0;
  #tail: Promise<unknown> = Promise.resolve();
  lastUsed = Date.now();

  constructor(host: TreeHost, kit: ChatKit, id: number, cwd: string) {
    this.id = id;
    this.#host = host;
    this.#kit = kit;
    this.#mirror = new Mirror(kit, cwd, `c${id}`);
    this.#core = createNavigateTreeCore(this.#api(), (n) => host.readEnv(n), {
      loadBackgroundWork: async () => ({
        readBackgroundWorkPolicy: kit.readBackgroundWorkPolicy,
        snapshotBackgroundWork: () => ({
          items: Array.from({ length: this.#idle.pending }),
        }),
        sessionIdentityForms: (sm) => [sm.getSessionId()],
      }),
      setTimer: (fn, ms) => this.#setTimer(fn, ms),
      clearTimer: (handle) => {
        if ((handle as { clear(): void } | undefined)?.clear) {
          (handle as { clear(): void }).clear();
        }
      },
    });
  }

  /** Nothing runs, no timer waits: it can be dropped and built again. */
  get idle(): boolean {
    return !this.#running && this.#timers === 0 && !this.#mirror.dirty;
  }

  // -- one thing at a time ---------------------------------------------------

  #locked<T>(work: () => Promise<T>): Promise<T> {
    this.lastUsed = Date.now();
    const next = this.#tail.then(work, work);
    this.#tail = next.catch(() => {});
    return next;
  }

  /** The app goes on as without the extension when something here fails. */
  async #safely<T>(
    what: string,
    work: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await this.#locked(work);
    } catch (error) {
      this.#host.log(
        `navigate_tree: ${what} in chat ${this.id} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      return undefined;
    }
  }

  // -- pi's API for the core -------------------------------------------------

  #api(): ExtensionAPI {
    const sm = () => this.#mirror.sm;
    const api = {
      on: (name: string, handler: Handler) => {
        const list = this.#handlers.get(name);
        if (list) list.push(handler);
        else this.#handlers.set(name, [handler]);
      },
      events: {
        on: (name: string, handler: (data: unknown) => void) => {
          const list = this.#bus.get(name);
          if (list) list.push(handler);
          else this.#bus.set(name, [handler]);
        },
        emit: (name: string, data: unknown) => {
          if (name === ALIAS_MAP_REQUEST_EVENT) this.#sendAliases();
          else for (const handler of this.#bus.get(name) ?? []) handler(data);
        },
      },
      registerTool: (tool: never) => {
        this.#tool = tool;
      },
      setLabel: (id: string, label: string | undefined) => {
        sm().appendLabelChange(id, label);
      },
      appendEntry: (customType: string, data: unknown) => {
        sm().appendCustomEntry(customType, data);
      },
      getSettings: () => this.#host.settings(),
      sendMessage: (
        message: OutMessage,
        options?: { triggerTurn?: boolean },
      ) => {
        if (this.#running) this.#steers.push(message);
        else if (options?.triggerTurn) void this.#submit(message);
        else this.#append(message);
      },
    };
    return api as unknown as ExtensionAPI;
  }

  #sendAliases(): void {
    const aliases = { ...this.#host.aliases?.() };
    // Pi Roam's messages name the kind of provider ("compatible"), and the
    // person's settings the provider itself. pi compares a message's provider
    // with the model's, so neither is renamed: the kind becomes an alias.
    const kind = this.#model?.provider;
    const account = this.#account;
    if (kind && account && account !== kind) {
      aliases[kind] = aliases[account] ?? account;
    }
    for (const handler of this.#bus.get(ALIAS_MAP_EVENT) ?? []) {
      handler({ aliases });
    }
  }

  async #readModel(door: Pick<TaskDoor, "model">): Promise<void> {
    const now = await door.model();
    if (!now) return;
    const same =
      this.#account === now.account &&
      this.#model?.provider === now.model.provider;
    this.#model = now.model;
    this.#account = now.account;
    if (!same) this.#sendAliases();
  }

  #append(message: OutMessage): void {
    this.#mirror.sm.appendCustomMessageEntry(
      message.customType,
      message.content,
      message.display,
      message.details,
    );
  }

  /** Start a run with a message of the core. */
  async #submit(message: OutMessage): Promise<void> {
    await this.#safely("starting a turn", async () => {
      const door = await this.#host.chat(this.id);
      const { content, ...rest } = message;
      await door?.submit({
        type: "input",
        content,
        entry: {
          kind: KINDS.message,
          data: { pi: { type: "custom_message", ...rest } },
        },
      });
    });
  }

  /** A timer that knows, when it fires, whether other work is still due. */
  #setTimer(fn: () => void, ms: number): { clear(): void } {
    let live = true;
    this.#timers++;
    const done = () => {
      if (live) this.#timers--;
      live = false;
    };
    const handle = setTimeout(async () => {
      try {
        await this.#locked(async () => {
          const door = await this.#host.chat(this.id);
          this.#idle = {
            pending: await this.#host.pendingWork(this.id),
            busy: (await door?.busy()) ?? true,
          };
        });
      } catch (error) {
        this.#host.log(
          `navigate_tree: the idle check of chat ${this.id} failed: ${String(error)}`,
        );
        done();
        return;
      }
      if (!live) return;
      done();
      fn();
      // The note about the idle rewind is written outside a run.
      await this.#safely("saving", () => this.#saveOutside());
    }, ms);
    handle.unref?.();
    return {
      clear: () => {
        clearTimeout(handle);
        done();
      },
    };
  }

  #ctx(): ExtensionContext {
    const self = this;
    return {
      sessionManager: this.#mirror.sm,
      get model() {
        return self.#model;
      },
      cwd: this.#mirror.sm.getCwd(),
      hasUI: !this.#subagent,
      ui: {
        notify: (text: string, level: "info" | "warning" | "error" = "info") =>
          self.#host.notify(self.id, text, level),
      },
      signal: this.#signal,
      isProjectTrusted: () => true,
      isIdle: () => !self.#running,
      hasPendingMessages: () => self.#idle.busy,
      getContextUsage: () =>
        self.#model && self.#kit.contextUsage(self.#mirror.sm, self.#model),
    } as unknown as ExtensionContext;
  }

  // -- events ----------------------------------------------------------------

  /** Send an event to every handler; the last answer that is one wins. */
  async #emit(type: string, event: Record<string, unknown>): Promise<Result> {
    const ctx = this.#ctx();
    let result: Result;
    for (const handler of this.#handlers.get(type) ?? []) {
      const answer = (await handler({ type, ...event }, ctx)) as Result;
      if (answer !== undefined) result = answer;
      if (answer?.block === true) return answer;
      if (answer?.payload !== undefined) event.payload = answer.payload;
    }
    return result;
  }

  /** A boundary, as pi's runner runs it: each handler sees the lists so far. */
  async #boundary(
    type: "turn_end" | "agent_before_settle",
    event: Record<string, unknown>,
  ): Promise<boolean> {
    const ctx = this.#ctx();
    let entries: SessionBoundaryDraft[] = [];
    let goOn = false;
    for (const handler of this.#handlers.get(type) ?? []) {
      const answer = (await handler(
        { type, ...event, entries, continue: goOn },
        ctx,
      )) as
        | { entries?: SessionBoundaryDraft[]; continue?: boolean }
        | undefined;
      if (answer?.entries) entries = answer.entries;
      if (answer?.continue !== undefined) goOn = answer.continue;
    }
    const sm = this.#mirror.sm;
    for (const draft of entries) {
      if (draft.type === "custom") {
        sm.appendCustomEntry(draft.customType, draft.data);
      } else if (draft.type === "custom_message") {
        sm.appendCustomMessageEntry(
          draft.customType,
          draft.content,
          draft.display,
          draft.details,
        );
      } else if (draft.type === "context_edit") {
        sm.appendContextEdit(draft.targetId, draft.replacement);
      }
    }
    return goOn;
  }

  // -- the conversation and its mirror ---------------------------------------

  async #sync(door: Pick<TaskDoor, "entries" | "model">): Promise<void> {
    await this.#readModel(door);
    const { added, compacted } = this.#mirror.replay(
      await door.entries(this.#mirror.last),
    );
    if (!this.#started) {
      this.#started = true;
      this.#subagent = await this.#host.isSubagent(this.id);
      this.#turnSeen = this.#lastReply()?.native ?? 0;
      await this.#emit("session_start", { reason: "startup" });
      return;
    }
    if (compacted) await this.#emit("session_compact", {});
    if (added.some((entry) => this.#host.isPersonInput(entry))) {
      await this.#emit("input", { source: "interactive" });
    }
  }

  #commitOf(door: Pick<TaskDoor, "commit">): MirrorCommit {
    return (change) =>
      door.commit(async (tx) => {
        await change(
          async (draft) => (await tx.appendEntry(this.id, draft)).id,
        );
      });
  }

  async #save(door: Pick<TaskDoor, "commit">): Promise<void> {
    await this.#mirror.save(this.#commitOf(door));
  }

  /** Outside a run only: during one, the next hook saves. */
  async #saveOutside(): Promise<void> {
    if (!this.#mirror.dirty) return;
    const door = await this.#host.chat(this.id);
    if (door && !(await door.busy())) await this.#save(door);
  }

  /** The newest reply on the branch. */
  #lastReply():
    | { entry: SessionEntry & { type: "message" }; native: number }
    | undefined {
    const entry = this.#mirror.sm
      .getBranch()
      .findLast(
        (e): e is SessionEntry & { type: "message" } =>
          e.type === "message" && e.message.role === "assistant",
      );
    return entry && { entry, native: Number.parseInt(entry.id.slice(1), 10) };
  }

  /** The turn's end for reply `native`: true when the run must go on. */
  async #turnEnd(native: number, results: readonly number[]): Promise<boolean> {
    this.#turnSeen = native;
    const sm = this.#mirror.sm;
    const reply = sm.getEntry(`d${native}`);
    if (reply?.type !== "message") return false;
    const toolEntries = results
      .map((id) => sm.getEntry(`d${id}`))
      .filter((e) => e?.type === "message");
    const toolResults = toolEntries.map((e) => {
      const message = (e as { message: Message }).message;
      return message.role === "toolResult" &&
        this.#details.has(message.toolCallId)
        ? { ...message, details: this.#details.get(message.toolCallId) }
        : message;
    });
    return await this.#boundary("turn_end", {
      turnIndex: this.#turnIndex++,
      message: reply.message,
      toolResults,
      messageEntryId: reply.id,
      toolResultEntryIds: toolEntries.map((e) => e?.id),
    });
  }

  // -- pi-durable's hooks ----------------------------------------------------

  /**
   * Before each request: the messages to send, or undefined for the app's own.
   * `tools` are the names the agent may call.
   */
  beforeRequest(
    door: TaskDoor,
    tools: readonly string[],
  ): Promise<Message[] | undefined> {
    return this.#safely("preparing a request", async () => {
      this.#signal = door.signal;
      await this.#sync(door);
      if (!this.#running) {
        this.#running = true;
        this.#turnIndex = 0;
        this.#letFail = false;
        this.#steers = [];
        if (!this.#continuing) {
          await this.#emit("before_agent_start", {
            systemPromptOptions: { selectedTools: tools, sections: {} },
          });
        }
        this.#continuing = false;
        await this.#emit("agent_start", {});
      }
      const context = await this.#emit("context", { messages: [] });
      const messages = this.#mirror.touched
        ? this.#request((context?.messages ?? []) as Message[])
        : undefined;
      await this.#emit("message_start", {
        message: { role: "assistant", content: [] },
      });
      await this.#save(door);
      return messages;
    });
  }

  /** The core's context as provider messages, the system messages in place. */
  #request(context: readonly Message[]): Message[] {
    const { entries } = this.#mirror.sm.buildSessionProjection();
    // The core cut the context at its summary request: nothing after it goes
    // out, a later change of the system prompt included.
    const cut =
      entries.flatMap((e) => e.messages).filter((m) => m.role !== "system")
        .length > context.length;
    const out: Message[] = [];
    let at = 0;
    for (const { sourceEntry, messages } of entries) {
      if (cut && at >= context.length) break;
      // Another writer's compaction goes out in the app's own words.
      const foreign = this.#mirror.foreignMessages(sourceEntry.id);
      for (const message of messages) {
        if (message.role === "system") {
          out.push(message as Message);
          continue;
        }
        const next = context[at++];
        out.push(...(foreign ?? this.#kit.convertToLlm([next] as never[])));
      }
    }
    const kept = this.#kit.orderToolResults(
      out.filter((m) => m.role !== "assistant" || !EXCLUDED.has(m.stopReason)),
    );
    const system = kept.findIndex((m) => m.role === "system");
    if (system > 0) kept.unshift(...kept.splice(system, 1));
    return kept;
  }

  /** The body to send instead, or undefined. */
  beforeProviderRequest(payload: unknown): Promise<unknown> {
    return this.#safely("marking the anchor", async () => {
      const event = { payload };
      await this.#emit("before_provider_request", event);
      return event.payload === payload ? undefined : event.payload;
    });
  }

  /** A reply, before it is stored: keeps the run open when the core takes it. */
  afterResponse(message: Message, door: TaskDoor): Promise<void> {
    return this.#safely("reading a reply", async () => {
      if (message.role !== "assistant") return;
      this.#signal = door.signal;
      await this.#readModel(door);
      await this.#emit("message_end", { message });
      if (
        message.stopReason !== "toolUse" &&
        !this.#letFail &&
        this.#core.takesTurn(this.#mirror.sm, message, this.#model)
      ) {
        const id = `${TURN_CALL_PREFIX}${message.stopReason}-${crypto.randomUUID().slice(0, 8)}`;
        const open = message as { content: unknown[]; stopReason: string };
        open.content = [
          ...message.content.filter((part) => part.type !== "toolCall"),
          {
            type: "toolCall",
            id,
            name: "navigate_tree",
            arguments: { action: "list" },
          },
        ];
        open.stopReason = "toolUse";
      }
      await this.#save(door);
    }) as Promise<void>;
  }

  /** The reason a call is blocked, or undefined. */
  beforeTool(call: HookCall): Promise<string | undefined> {
    if (call.id.startsWith(TURN_CALL_PREFIX)) return Promise.resolve(undefined);
    return this.#safely("checking a call", async () => {
      const answer = await this.#emit("tool_call", {
        toolName: call.name,
        toolCallId: call.id,
        input: call.arguments,
        parentToolCallId: call.parent?.callId,
      });
      if (answer?.block !== true) return undefined;
      const reason = String(answer.reason ?? "");
      this.#blocked.set(call.id, {
        reason,
        terminate: answer.terminate === true,
      });
      return reason;
    });
  }

  /** What to change in a call's result, or undefined. */
  afterTool(
    call: HookCall,
    result: { readonly isError?: boolean; readonly details?: unknown },
  ): Promise<{ text?: string; isError: boolean } | undefined> {
    if (call.id.startsWith(TURN_CALL_PREFIX)) {
      return Promise.resolve({ text: "", isError: false });
    }
    return this.#safely("reading a result", async () => {
      const blocked = this.#blocked.get(call.id);
      // pi sends no tool_result for a blocked call.
      if (blocked) return { text: blocked.reason, isError: true };
      const answer = await this.#emit("tool_result", {
        toolName: call.name,
        toolCallId: call.id,
        input: call.arguments,
        parentToolCallId: call.parent?.callId,
        details: this.#details.get(call.id) ?? result.details,
        isError: result.isError === true,
      });
      return answer?.isError === true && result.isError !== true
        ? { isError: true }
        : undefined;
    });
  }

  /** The tool itself. A failure here is the call's failure, so it throws. */
  execute(callId: string, args: unknown, door: TaskDoor): Promise<ToolAnswer> {
    return this.#locked(async () => {
      this.#signal = door.signal;
      this.#running = true;
      await this.#sync(door);
      const tool = this.#tool;
      if (!tool) throw new Error("navigate_tree is not ready");
      const execute = tool.execute as unknown as (
        ...args: unknown[]
      ) => Promise<ToolAnswer>;
      const answer = await execute(
        callId,
        args,
        door.signal,
        undefined,
        this.#ctx(),
      );
      this.#details.set(callId, answer.details);
      await this.#save(door);
      return answer;
    });
  }

  /** A tool round has ended: true when the run must end here. */
  afterTools(
    assistant: number,
    results: readonly number[],
    door: TaskDoor,
  ): Promise<boolean | undefined> {
    return this.#safely("ending a turn", async () => {
      this.#signal = door.signal;
      // Also true when this process started in the middle of the run.
      this.#running = true;
      await this.#sync(door);
      const reply = this.#mirror.sm.getEntry(`d${assistant}`);
      const real =
        reply?.type === "message" && reply.message.role === "assistant"
          ? reply.message.stopReason
          : "toolUse";
      let goOn = await this.#turnEnd(assistant, results);
      if (real === "error") {
        // pi's loop ended with the error; the core recovers as it settles.
        goOn = await this.#boundary("agent_before_settle", {
          outcome: "error",
        });
      }
      const blocked = [...this.#blocked.values()];
      this.#blocked.clear();
      this.#details.clear();
      const steered = this.#steers.splice(0);
      for (const message of steered) this.#append(message);
      await this.#save(door);
      if (goOn || steered.length > 0) return false;
      if (real === "error") {
        // Nothing to rewind: the same request fails again, and that error is
        // the run's end, as in pi.
        this.#letFail = true;
        return false;
      }
      return (
        real !== "toolUse" ||
        (blocked.length > 0 && blocked.every((b) => b.terminate))
      );
    });
  }

  /** A run has ended. */
  runEnded(aborted: boolean, failed: boolean): Promise<void> {
    return this.#safely("ending a run", async () => {
      const door = await this.#host.chat(this.id);
      if (!door || !this.#started) return;
      this.#signal = undefined;
      await this.#sync(door);
      const last = this.#lastReply();
      if (last && last.native > this.#turnSeen) {
        await this.#turnEnd(last.native, []);
      }
      await this.#emit("agent_end", {
        messages: last ? [last.entry.message] : [],
      });
      const goOn = await this.#boundary("agent_before_settle", {
        outcome: aborted ? "aborted" : failed ? "error" : "completed",
      });
      this.#running = false;
      this.#blocked.clear();
      this.#details.clear();
      const steered = this.#steers.splice(0);
      const busy = await door.busy();
      if (busy) {
        // The next run has started: it reads what is saved there.
        for (const message of steered) this.#append(message);
        return;
      }
      await this.#save(door);
      if (steered.length > 0 && !aborted) {
        // pi's loop reads a message sent at the last turn's end in the same run.
        const lastSteer = steered.pop() as OutMessage;
        for (const message of steered) this.#append(message);
        await this.#save(door);
        void this.#submit(lastSteer);
        return;
      }
      for (const message of steered) this.#append(message);
      if (goOn) {
        this.#continuing = true;
        await this.#save(door);
        await door.submit({ type: "continue" });
        return;
      }
      await this.#emit("agent_settled", { aborted });
      await this.#save(door);
    }) as Promise<void>;
  }

  /** The tool as the core registers it, for the app's tool list. */
  get tool(): CoreTool {
    if (!this.#tool) throw new Error("the core registered no tool");
    return this.#tool as unknown as CoreTool;
  }

  /** Forget the chat: its timers, and what the core keeps of it. */
  async close(): Promise<void> {
    await this.#safely("closing", async () => {
      await this.#emit("session_shutdown", {});
    });
  }
}

export type { ChatDoor };
