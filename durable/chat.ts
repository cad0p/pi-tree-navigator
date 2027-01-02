/**
 * One chat of a pi-durable app, run by the pi CLI extension's core.
 *
 * The core listens to pi's events and calls pi's API. This file sends it the
 * same events, in pi's order, from pi-durable's hooks, and gives it the same
 * API over the mirror (mirror.ts). No rule of the rewind lives here.
 *
 * pi keeps a run going after a reply when a `turn_end` handler says so.
 * pi-durable keeps it going only after a tool round. So when the core will
 * answer a reply (a summary, an overflow), the reply is stored as one hidden
 * call (`hideReply`), and its round is the turn's end.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  Message,
  Model,
  Usage,
} from "@earendil-works/pi-ai";
import type {
  BranchSummaryEntry,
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
  SUMMARY_REQUEST_CUSTOM_TYPE,
} from "../extensions/navigate-tree/core.ts";
import {
  formatIdleMinutes,
  IDLE_REWIND_CUSTOM_TYPE,
  IDLE_REWIND_NOTE_TYPE,
} from "../extensions/navigate-tree/idle-rewind.ts";
import {
  asidesByEntry,
  Cleaner,
  type ExportReader,
  isWrapped,
  type Note,
  UNTOLD,
} from "./export-clean.ts";
import type {
  ChatDoor,
  ChatModel,
  EntryWriter,
  MoveOrder,
  TreeHost,
} from "./host.ts";
import {
  dataOf,
  hideReply,
  KINDS,
  Mirror,
  type MirrorCommit,
  type MirrorKit,
  type NativeEntry,
  type NativeView,
  promptFront,
  realMessage,
  TURN_CALL_PREFIX,
} from "./mirror.ts";
import type { MoveHold } from "./move-task.ts";
import {
  changesOf,
  type Front,
  type Placed,
  placeSystem,
  same as sameMessage,
} from "./prompt-front.ts";
import {
  copyText,
  hereOf,
  moveLine,
  pick,
  type Said,
  sameplace,
  type TreeFilter,
  type TreeView,
  treeView,
} from "./tree.ts";
import type { CacheTouch } from "./warming.ts";

/** pi's functions a chat needs besides the core's own. */
export interface ChatKit extends MirrorKit {
  /** `then` runs after each rewind of `sm`, before the model is told that it is done. */
  onRewound(sm: SessionManager, then: () => Promise<void>): void;
  orderToolResults(messages: Message[]): Message[];
  /** All system messages as one, with what holds after the last of them. */
  currentSystemMessage(messages: Message[]): Message | undefined;
  estimateTokens(message: Message): number;
  contextUsage(sm: SessionManager, model: Model<Api>): ContextUsage | undefined;
  /** pi's session file of a branch. */
  serializeBranch(
    sm: Pick<SessionManager, "getSessionId" | "getCwd" | "getBranch">,
  ): string;
  readBackgroundWorkPolicy: BackgroundWorkApi["readBackgroundWorkPolicy"];
  /** Minutes the provider keeps the model's prompt cache; undefined: unknown. */
  promptCacheLifetime(model: Model<Api>): number | undefined;
  /**
   * pi's summary of what going from `from` to `to` leaves behind; undefined
   * when that is nothing.
   */
  summarizeBranch(
    sm: SessionManager,
    from: string | null,
    to: string | null,
    options: {
      model: Model<Api>;
      stream: StreamFn;
      signal: AbortSignal;
      instructions?: string;
    },
  ): Promise<BranchSummary | undefined>;
}

export type BranchSummary =
  | (Pick<BranchSummaryEntry, "summary" | "details"> & { usage?: Usage })
  | { readonly aborted: true }
  | { readonly error: string };

/** How a person's move to another point of the tree ended. */
export type MoveAnswer =
  /** `text` is what goes back to the input field: the message picked. */
  | { readonly kind: "moved" | "already"; readonly text?: string }
  | { readonly kind: "cancelled" }
  | {
      readonly kind: "refused";
      /** The agent works; another move is under way; no such entry. */
      readonly why: "working" | "moving" | "gone";
    }
  | { readonly kind: "failed"; readonly error: string };

export interface ExportAsk {
  readonly jsonl: boolean;
  /** The last piece's `next`; none asks for the first piece. */
  readonly from?: ExportPlace | undefined;
}

/** Where a piece starts, in the chat as the first piece found it. */
export interface ExportPlace {
  readonly leaf: string | null;
  /** How many entries there were. */
  readonly end: number;
  readonly entry: number;
  /** Characters into that entry and its note, or into the .jsonl. */
  readonly at: number;
  /** Characters of the .jsonl. */
  readonly size?: number | undefined;
}

export interface ExportPiece {
  /** The file's name, without its ending. */
  readonly name: string;
  readonly text: string;
  /** What `draw` made of the calls in this piece, as JSON members. */
  readonly tools?: string;
  /** The entries' `Note`s in this piece, as JSON members with a comma after each. */
  readonly notes?: string;
  readonly next?: ExportPlace;
}

interface ToolCallPart {
  readonly type: string;
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

interface ToolResultPart {
  readonly content: unknown;
  readonly details?: unknown;
  readonly isError: boolean;
}

/** A tool call as HTML, under the names pi's export page reads. */
export type DrawCall = (
  call: ToolCallPart,
  result: ToolResultPart | undefined,
) => object | undefined;

/** Reads and one commit of the task a hook or a tool runs in. */
export interface TaskDoor {
  entries(after: number): Promise<readonly NativeEntry[]>;
  commit(change: (tx: EntryWriter) => Promise<void>): Promise<unknown>;
  model(): Promise<ChatModel | undefined>;
  readonly signal: AbortSignal | undefined;
}

/** The same in a request's hook. */
export interface RequestDoor extends TaskDoor {
  /** The chat, up to an entry or whole, as the app itself reads it for the model. */
  read(at?: number): Promise<NativeView>;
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

const LATE = "an entry came in between";
const EXCLUDED = new Set(["aborted", "error", "deferred"]);
/** How long a move waits for a stopped run to end. */
const STOP_WAIT_MS = 5_000;
const STOP_POLL_MS = 50;
/** Characters of an export in one answer: the page's link takes no endless one. */
const PIECE_MAX = 1_000_000;
/** At most `max` characters from `at` on, never half of a pair (an emoji). */
function cut(text: string, at: number, max: number): string {
  const end = at + max;
  const half = end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "");
  return text.slice(at, half ? end - 1 : end);
}

/** The tool calls of an entry as `draw` makes them, each a JSON member. */
function drawCalls(
  entry: SessionEntry,
  results: ReadonlyMap<string, ToolResultPart>,
  draw: DrawCall,
): string[] {
  if (entry.type !== "message" || entry.message.role !== "assistant") return [];
  return entry.message.content.flatMap((part) => {
    if (part.type !== "toolCall") return [];
    const drawn = draw(part, results.get(part.id));
    return drawn === undefined
      ? []
      : `${JSON.stringify(part.id)}:${JSON.stringify(drawn)}`;
  });
}

/**
 * How many times larger than the change what is kept, the prompt included, must
 * be for the change to go out as text of its own. Each later request then reads
 * the old text and the new one from the cache: at this size it takes 35 to 70
 * requests, by the model's prices, until that costs more than paying for what is
 * kept once.
 */
const KEPT_PER_CHANGE = 3;

/** How often a move starts over when another entry of ours came first. */
const MOVE_TRIES = 3;
/** An idle rewind this much too late finds the prompt cache gone. */
const LATE_MS = 60_000;
const MINUTE_MS = 60_000;
const ALIAS_MAP_EVENT = "pi-fallback-provider:aliases";
const ALIAS_MAP_REQUEST_EVENT = "pi-fallback-provider:aliases:request";

/**
 * Whether the prompt cache is gone when a stored idle timer is taken up again.
 *
 * WHEN THE WARMING SAYS, IT DECIDES (`touchedAt`). A cache kept warm across a
 * restart is refreshed by another plugin, in another process or beside this one,
 * so neither how late this wake is nor when this process started says anything
 * about the entry: the age of its last touch does. A wake whose due moment fell
 * inside the downtime is then taken up as any other, because the entry it was
 * waiting for is still there.
 *
 * OTHERWISE, TODAY'S RULE. The refreshes end with the process that sent the last
 * request; a plugin update starts this code anew in the same process, so they go
 * on then; and a wake more than a minute late finds the entry gone.
 */
export function cacheExpired(at: {
  readonly now: number;
  readonly due: number;
  readonly repliedAt: number;
  readonly lifetimeMs: number;
  readonly processStartedAt: number | undefined;
  /**
   * When a request of the chat was last answered from that cache (ms), from an
   * app whose warming goes on over a restart (host.ts `cacheTouchedAt`,
   * warming.ts); undefined when no such warming is known.
   */
  readonly touchedAt?: number | undefined;
}): boolean {
  if (at.touchedAt !== undefined) {
    return at.now - at.touchedAt > at.lifetimeMs;
  }
  if (at.now - at.due > LATE_MS) return true;
  const { processStartedAt: started } = at;
  if (started !== undefined && started <= at.repliedAt) return false;
  return at.now - at.repliedAt > at.lifetimeMs + LATE_MS;
}

/** What the last request held of one entry. */
interface Sent {
  readonly id: string;
  /** Its Durable entry. */
  readonly native: number;
  readonly messages: readonly Message[];
  /** A jump back, with the entries that lead the request since (`promptFront`). */
  readonly jump?: { readonly front: readonly number[] | undefined };
}

/** What the hooks before ours made of an entry's messages. */
type Given = ReadonlyMap<
  string,
  { readonly was: Message; readonly now: readonly Message[] }
>;

/** By entry and place in it; undefined when the request isn't this chat's. */
function givenOf(
  view: NativeView,
  messages: readonly Message[],
): Given | undefined {
  const changes = changesOf(view.messages, messages);
  if (!changes) return undefined;
  const given = new Map<
    string,
    { readonly was: Message; readonly now: readonly Message[] }
  >();
  if (changes.size === 0) return given;
  view.entries.forEach(({ id }, i) => {
    view.contributions[i]?.forEach((was, n) => {
      const now = changes.get(was);
      if (now) given.set(id + " " + n, { was, now });
    });
  });
  return given;
}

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
  /** The provider as the model reference names it: Pi Roam's provider thing's id. */
  #refProvider: string | undefined;
  #signal: AbortSignal | undefined;
  #subagent = false;
  /** The provider name in the replies, by the name the app lists it under. */
  readonly #kinds = new Map<string, string>();
  /** A person has written in this chat, whoever wrote last. */
  #personWrote = false;
  /** Messages the core sent during a turn, placed after it. */
  #steers: OutMessage[] = [];
  /** Calls the core blocked, with whether the run must end there. */
  readonly #blocked = new Map<string, { reason: string; terminate: boolean }>();
  readonly #details = new Map<string, unknown>();
  /** What the idle check may read without waiting. */
  #busy = false;
  #timers = 0;
  /** When the idle rewind is due, while its timer runs in this process. */
  #idleDue: number | undefined;
  /** When the live idle timer ends that isn't stored, because no rewind could come of it. */
  #idleUnstored: number | undefined;
  /** A run ended in this process, so the core has armed what there is to arm. */
  #settledHere = false;
  /** The folder's own tree-navigator.json, as the core last loaded it. */
  #folderTree: string | undefined;
  /** The folder's own background-work.json, read before the idle timer is set. */
  #folderWait: string | undefined;
  /** The idle rewind a restart interrupted: due now, or skipped with `cold`. */
  #resumed: { readonly cold: string | undefined } | undefined;
  /** A plugin update replaced this chat: the new code takes the stored timer up. */
  #retired = false;
  /** The core sets its second, short timer while its first one fires. */
  #confirming = false;
  #tail: Promise<unknown> = Promise.resolve();
  #sent: readonly Sent[] = [];
  /** The branch point whose rewind leaves the front as it is, and that front. */
  #stays:
    | { readonly at: string; readonly front: readonly number[] }
    | undefined;
  lastUsed = Date.now();

  constructor(host: TreeHost, kit: ChatKit, id: number, cwd: string) {
    this.id = id;
    this.#host = host;
    this.#kit = kit;
    this.#mirror = new Mirror(kit, cwd, `c${id}`, (branchPoint) =>
      branchPoint === this.#stays?.at ? this.#stays.front : undefined,
    );
    kit.onRewound(this.#mirror.sm, () => this.#rewound());
    this.#core = createNavigateTreeCore(this.#api(), (n) => host.readEnv(n), {
      loadBackgroundWork: async () => ({
        readBackgroundWorkPolicy: (options) => this.#waitPolicy(options),
      }),
      said: (entry) => this.#said(entry),
      projectConfig: () => this.#folderTree,
      setTimer: (fn, ms, mayRewind) => this.#setTimer(fn, ms, mayRewind),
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
        if (this.#resumed?.cold && customType === IDLE_REWIND_NOTE_TYPE) return;
        sm().appendCustomEntry(customType, data);
      },
      getSettings: () => this.#host.settings(),
      sendMessage: (
        message: OutMessage,
        options?: { triggerTurn?: boolean },
      ) => {
        const cold = this.#resumed?.cold;
        if (cold && message.customType === IDLE_REWIND_CUSTOM_TYPE) {
          this.#host.notify(this.id, cold, "info");
        } else if (this.#running) this.#steers.push(message);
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

  /**
   * The chat's model, under the provider name its replies carry. Pi Roam lists
   * a model under the person's account and stamps the reply with the kind of
   * provider; the core takes a reply for the model's only when both agree.
   * `reply` is the one this model has just given.
   */
  async #readModel(
    door: Pick<TaskDoor, "model">,
    reply?: AssistantMessage,
  ): Promise<void> {
    const now = await door.model();
    if (!now) return;
    const { id, provider: listed } = now.model;
    if (reply?.model === id) this.#kinds.set(listed, reply.provider);
    const last = this.#lastReply()?.entry.message as
      | AssistantMessage
      | undefined;
    const provider =
      this.#kinds.get(listed) ??
      (last?.model === id ? last.provider : undefined) ??
      now.account;
    const same =
      this.#account === now.account && this.#model?.provider === provider;
    this.#model = { ...now.model, provider };
    this.#account = now.account;
    this.#refProvider = now.refProvider;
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

  /** What other plugins have to say after a rewind, right behind its summary: in the CLI they hear `session_tree`. */
  async #rewound(): Promise<void> {
    try {
      const shown = this.#mirror.shown();
      const signal = this.#signal;
      // Stop doesn't wait for them: the rewind itself is done.
      const stopped = new Promise<undefined>((resolve) => {
        if (signal?.aborted) resolve(undefined);
        signal?.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
      });
      const said =
        (await Promise.race([this.#host.rewound?.(this.id, shown), stopped])) ??
        [];
      for (const { from, text } of said) {
        this.#mirror.sm.appendCustomMessageEntry(from, text, true);
      }
    } catch (error) {
      this.#host.log(
        `navigate_tree: what other plugins add after a rewind of chat ${this.id} failed: ${String(error)}`,
      );
    }
  }

  /** Start a run with a message of the core. */
  async #submit(message: OutMessage): Promise<void> {
    await this.#safely("starting a turn", async () => {
      const door = await this.#host.chat(this.id);
      await door?.submit({
        type: "input",
        requestId: `tree:${crypto.randomUUID()}`,
        content: message.content,
        entry: {
          kind: KINDS.message,
          data: dataOf({ type: "custom_message", ...message }, "content"),
        },
      });
    });
  }

  /**
   * A timer that knows, when it fires, whether the chat is at work. One that no rewind can come of isn't stored: the app
   * would start a chat nobody has open for nothing. A new anchor or a move can change that, so they store it after all.
   */
  #setTimer(fn: () => void, ms: number, mayRewind = true): { clear(): void } {
    let live = true;
    this.#timers++;
    const first = !this.#confirming;
    if (first && mayRewind) this.#idleDue = Date.now() + ms;
    else if (first) this.#idleUnstored = Date.now() + ms;
    const done = () => {
      if (live) this.#timers--;
      if (live && first) {
        this.#idleDue = undefined;
        this.#idleUnstored = undefined;
      }
      live = false;
    };
    if (first && this.#resumed) ms = 0;
    else if (first && mayRewind) void this.#store(Date.now() + ms);
    const ring = async () => {
      if (this.#retired) return done();
      try {
        await this.#locked(async () => {
          const door = await this.#host.chat(this.id);
          // As in the CLI, a chat that is being compacted isn't idle.
          this.#busy =
            !door || (await door.busy()) || (await door.compacting());
        });
      } catch (error) {
        this.#host.log(
          `navigate_tree: the idle check of chat ${this.id} failed: ${String(error)}`,
        );
        done();
        return;
      }
      if (!live) return;
      if (this.#retired) return done();
      done();
      this.#confirming = true;
      try {
        fn();
      } finally {
        this.#confirming = false;
      }
      // The note about the idle rewind is written outside a run.
      await this.#safely("saving", () => this.#saveOutside());
    };
    const handle = setTimeout(ring, ms);
    handle.unref?.();
    return {
      clear: () => {
        clearTimeout(handle);
        done();
      },
    };
  }

  /** Keep the idle timer over a restart. */
  #store(due: number): Promise<void> {
    return this.#safely("storing the idle timer", async () => {
      await (await this.#host.chat(this.id))?.wakeAt(due);
    }) as Promise<void>;
  }

  /**
   * The stored idle timer woke: the time to sleep until, or undefined when it
   * is done. The timer of this process does the work itself. After a restart
   * there is none, and the core checks and rewinds from here.
   */
  wake(): Promise<number | undefined> {
    return this.#safely("waking the idle timer", async () => {
      const now = Date.now();
      const door = await this.#host.chat(this.id);
      // The harness is still opening.
      if (!door) return now + 1_000;
      if (this.#settledHere) {
        const due = this.#idleDue ?? 0;
        return due > now ? due : undefined;
      }
      if (this.#running || (await door.busy()) || (await door.compacting())) {
        return undefined;
      }
      await this.#sync(door);
      const last = await this.#idleSinceReply();
      if (!last) return undefined;
      const { reply, model, wait, due } = last;
      if (due > now) return due;
      const record = await this.#cacheTouch();
      // Another provider's or model's entry is not the one this wake would send.
      const touch =
        record !== undefined && this.#names(record, model) ? record : undefined;
      const cold = cacheExpired({
        now,
        due,
        repliedAt: reply.timestamp,
        // The entry's own life, when the warming that touched it says it: a
        // long retention outlives what the model alone answers.
        lifetimeMs:
          touch?.ttlMs ??
          (this.#kit.promptCacheLifetime(model) ?? wait) * MINUTE_MS,
        processStartedAt: this.#host.processStartedAt,
        touchedAt: touch?.at,
      });
      this.#resumed = {
        cold: cold
          ? `navigate_tree: no rewind after ${formatIdleMinutes(wait)} idle: ${
              touch === undefined
                ? "a restart stopped the prompt cache's refreshes, so it has expired"
                : "the prompt cache has not been refreshed since, so it has expired"
            }`
          : undefined,
      };
      await this.#emit("agent_settled", { aborted: false });
      return undefined;
    });
  }

  /**
   * When this chat's prompt cache was last answered from, when the app keeps it
   * warm over a restart (warming.ts). A failure is an unknown fact, never a cold
   * one.
   */
  async #cacheTouch(): Promise<CacheTouch | undefined> {
    try {
      return await this.#host.cacheTouchedAt?.(this.id);
    } catch (error) {
      this.#host.log(
        `navigate_tree: the last warm touch of chat ${this.id}'s prompt cache is unknown: ${String(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Whether a warming record is of this chat's own model, compared on the one
   * key both sides really keep: the provider as the model reference names it.
   *
   * NOT the other names Pi Roam has for a provider - the kind of API a reply is
   * stamped with (`model.provider`), or the account a person reads in Settings
   * (`#account`). Pi Roam keys a request's model by the provider's own id (a
   * thing's id, roam-accounts.ts), and the reference holds that same id; the
   * names are not it, which is why a record compared against them was never
   * taken. Nor would they be safe: two accounts of one provider are two
   * providers there, and a prompt cache belongs to one account, so an account
   * that changed between the reply and the wake must read as no touch.
   */
  #names(record: CacheTouch, model: Model<Api>): boolean {
    if (record.model !== model.id) return false;
    return (
      this.#refProvider !== undefined && record.provider === this.#refProvider
    );
  }

  /** The idle rewind's moment counted from the last reply, for a process that didn't see it come. */
  async #idleSinceReply() {
    const reply = this.#lastReply()?.entry.message;
    const model = this.#model;
    if (!reply || !model) return undefined;
    await this.#readFolderWait();
    const { maxBackgroundWait: wait } = this.#waitPolicy({
      cwd: this.#mirror.sm.getCwd(),
      model,
    }).policy;
    return { reply, model, wait, due: reply.timestamp + wait * MINUTE_MS };
  }

  /** The core loads tree-navigator.json when a session starts: true when the folder's is another one since. */
  async #readFolderTree(): Promise<boolean> {
    const before = this.#folderTree;
    this.#folderTree = await this.#folderFile("tree-navigator.json");
    return this.#folderTree !== before;
  }

  /** The core asks for the wait without waiting, so the file is read ahead. */
  async #readFolderWait(): Promise<void> {
    this.#folderWait = await this.#folderFile("background-work.json");
  }

  /** A file the app can't read doesn't count, and never keeps the chat from starting. */
  async #folderFile(
    name: Parameters<NonNullable<TreeHost["folderFile"]>>[1],
  ): Promise<string | undefined> {
    try {
      return await this.#host.folderFile?.(this.id, name);
    } catch (error) {
      this.#host.log(
        `navigate_tree: the folder's ${name} of chat ${this.id} could not be read: ${String(error)}`,
      );
      return undefined;
    }
  }

  /** That reader would open the folder's own file here, where the host reads it. */
  #waitPolicy(
    options: Parameters<ChatKit["readBackgroundWorkPolicy"]>[0],
  ): ReturnType<ChatKit["readBackgroundWorkPolicy"]> {
    const cwd = this.#host.agentDir;
    const own = join(cwd, ".pi", "background-work.json");
    return this.#kit.readBackgroundWorkPolicy({
      ...options,
      cwd,
      readFile: (path) => {
        if (path === own) return this.#folderWait ?? null;
        return existsSync(path) ? readFileSync(path, "utf8") : null;
      },
    });
  }

  /** The core's words, with the person's name for the model's provider. */
  #named(text: string): string {
    const model = this.#model;
    return model && this.#account
      ? text.replaceAll(
          `${model.provider}/${model.id}`,
          `${this.#account}/${model.id}`,
        )
      : text;
  }

  /**
   * An app has no terminal to ask about: a subagent's chat has no screen, and
   * the idle rewind (armed on `agent_settled`) needs a person who may come
   * back, so a chat only agents wrote in has none either. An open page does
   * not count.
   */
  #ctx(event?: string): ExtensionContext {
    const self = this;
    const hasUI =
      !this.#subagent && (event !== "agent_settled" || this.#personWrote);
    return {
      sessionManager: this.#mirror.sm,
      get model() {
        return self.#model;
      },
      cwd: this.#mirror.sm.getCwd(),
      hasUI,
      ui: {
        notify: (text: string, level: "info" | "warning" | "error" = "info") =>
          self.#host.notify(self.id, self.#named(text), level),
      },
      signal: this.#signal,
      isProjectTrusted: () => this.#folderTree !== undefined,
      isIdle: () => !self.#running,
      hasPendingMessages: () => self.#busy,
      getContextUsage: () =>
        self.#model && self.#kit.contextUsage(self.#mirror.sm, self.#model),
    } as unknown as ExtensionContext;
  }

  // -- events ----------------------------------------------------------------

  /** Send an event to every handler; the last answer that is one wins. */
  async #emit(type: string, event: Record<string, unknown>): Promise<Result> {
    const ctx = this.#ctx(type);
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

  /** Read what is new; true when another writer added something. */
  async #sync(door: Pick<TaskDoor, "entries" | "model">): Promise<boolean> {
    const { added, compacted } = this.#mirror.replay(
      await door.entries(this.#mirror.last),
    );
    await this.#readModel(door);
    const fromPerson = added.some((entry) => this.#host.isPersonInput(entry));
    if (fromPerson) this.#personWrote = true;
    if (!this.#started) {
      this.#started = true;
      this.#subagent = await this.#host.isSubagent(this.id);
      this.#turnSeen = this.#lastReply()?.native ?? 0;
      await this.#readFolderTree();
      await this.#emit("session_start", { reason: "startup" });
      return added.length > 0;
    }
    if (compacted) await this.#emit("session_compact", {});
    if (fromPerson) {
      await this.#emit("input", { source: "interactive" });
    }
    return added.length > 0;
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
    if (!door || ((await door.running()) && !(await door.moving()))) return;
    await this.#save(door);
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
   * `tools` are the names the agent may call, `messages` the app's own as the
   * hooks before this one left them.
   */
  beforeRequest(
    door: RequestDoor,
    tools: readonly string[],
    messages: readonly Message[],
  ): Promise<Message[] | undefined> {
    return this.#safely("preparing a request", async () => {
      this.#signal = door.signal;
      const given = givenOf(await door.read(), messages);
      const started = this.#started;
      await this.#sync(door);
      this.#resumed = undefined;
      if (!this.#running) {
        this.#running = true;
        this.#turnIndex = 0;
        this.#letFail = false;
        this.#steers = [];
        if (!this.#continuing) {
          // As the CLI's /reload, which an app doesn't have.
          if (started && (await this.#readFolderTree())) {
            await this.#emit("session_start", { reason: "reload" });
          }
          await this.#emit("before_agent_start", {
            systemPromptOptions: { selectedTools: tools, sections: {} },
          });
        }
        this.#continuing = false;
        await this.#emit("agent_start", {});
      }
      // What the core has added is read from the chat, like all the rest. The
      // core and the request see the same entries: one that came in between is
      // shown to the core first.
      do {
        await this.#emit("turn_start", {});
        await this.#save(door);
      } while (await this.#sync(door));
      const request = this.#mirror.touched
        ? this.#request(
            await this.#coreView(),
            await door.read(this.#mirror.last),
            given,
          )
        : undefined;
      await this.#emit("message_start", {
        message: { role: "assistant", content: [] },
      });
      await this.#save(door);
      return request;
    });
  }

  /** The conversation as the core wants it sent, of what the mirror holds. */
  async #coreView(): Promise<Message[]> {
    const { messages } = this.#mirror.sm.buildSessionProjection();
    const answer = await this.#emit("context_with_system", { messages });
    return ((answer?.messages ?? messages) as Message[]).filter(
      (message) => message.role !== "system",
    );
  }

  /**
   * The chat as the app reads it, the system messages in place but for a jump
   * back (`placeSystem`). Only the app knows what every writer's edits leave of
   * an entry, so no message is taken from the mirror. The core's context says
   * where the request ends, which calls it calls failed, and what a reply's
   * usage still counts (pi-ai sizes the next answer by it).
   *
   * Undefined when another hook has put something else in the chat's place:
   * that goes out. Not while a rewind waits for its summary: the next reply is
   * taken as one, so from the request for it on, all goes out as it is stored.
   */
  #request(
    context: readonly Message[],
    view: NativeView,
    given: Given | undefined,
  ): Message[] | undefined {
    const { sm } = this.#mirror;
    const { entries } = sm.buildSessionProjection();
    const keyOf = (id: string, message: Message) =>
      message.role === "toolResult" ? id + " " + message.toolCallId : id;
    const told = new Map<string, Message>();
    let at = 0;
    let last: SessionEntry | undefined;
    let cut = false;
    for (const { sourceEntry, messages } of entries) {
      const count = messages.filter((m) => m.role !== "system").length;
      // The core cut the context at its summary request: nothing after it goes
      // out, a later change of the system prompt included.
      if (count > 0 && at >= context.length) {
        cut = true;
        break;
      }
      const native = this.#mirror.nativeOf(sourceEntry.id);
      const id = native === undefined ? "" : this.#mirror.piIdOf(native);
      for (const message of context.slice(at, at + count)) {
        told.set(keyOf(id, message), message);
      }
      at += count;
      if (count > 0) last = sourceEntry;
    }
    const asks =
      last?.type === "custom_message" &&
      last.customType === SUMMARY_REQUEST_CUSTOM_TYPE;
    if (!given && !asks) return undefined;
    let end = view.entries.length;
    let asked = end;
    if (cut || asks) {
      const native = last && this.#mirror.nativeOf(last.id);
      asked = view.entries.findIndex((e) => e.id === native);
      if (asked < 0) throw new Error("the summary request is not in the chat");
      if (cut) end = asked + 1;
    }
    const sent = view.entries.slice(0, end).map((entry, i): Sent => {
      const id = this.#mirror.piIdOf(entry.id);
      const source = sm.getEntry(id);
      const messages = (view.contributions[i] ?? []).flatMap((stored, n) => {
        const change = i < asked ? given?.get(entry.id + " " + n) : undefined;
        return change && sameMessage(change.was, stored)
          ? change.now
          : [stored];
      });
      return {
        id,
        native: entry.id,
        messages: messages.flatMap((stored): Message[] => {
          const message = realMessage(stored);
          const core = told.get(keyOf(id, message));
          if (message.role === "assistant") {
            if (EXCLUDED.has(message.stopReason)) return [];
            return core?.role === "assistant"
              ? [{ ...message, usage: core.usage }]
              : [message];
          }
          if (message.role !== "toolResult") return [message];
          if (message.toolCallId.startsWith(TURN_CALL_PREFIX)) return [];
          return core?.role === "toolResult"
            ? [{ ...message, isError: core.isError }]
            : [message];
        }),
        ...(source?.type === "branch_summary" && {
          jump: { front: promptFront(source) },
        }),
      };
    });
    this.#sent = sent;
    return this.#arrange(sent).messages;
  }

  #arrange(sent: readonly Sent[]): Placed & { front: readonly number[] } {
    const kept = this.#kit.orderToolResults(sent.flatMap((e) => e.messages));
    const system = kept.findIndex((m) => m.role === "system");
    if (system > 0) kept.unshift(...kept.splice(system, 1));
    const prompts = new Map<number, Message>();
    for (const { native, messages } of sent) {
      const prompt = messages.find((m) => m.role === "system");
      if (prompt) prompts.set(native, prompt);
    }
    const jumps = new Map<Message, Front>();
    for (const { messages, jump } of sent) {
      if (!jump) continue;
      const front = jump.front?.map((native) => {
        // The jump has left out most of them.
        const prompt = prompts.get(native) ?? this.#mirror.systemOf(native);
        if (prompt) prompts.set(native, prompt);
        return prompt;
      });
      const whole = front?.filter((m) => m !== undefined);
      for (const m of messages) {
        if (m.role === "system") continue;
        jumps.set(m, whole?.length === front?.length ? whole : undefined);
      }
    }
    const placed = placeSystem(kept, jumps, this.#kit.currentSystemMessage);
    const front = [...prompts]
      .filter(([, prompt]) => placed.head.includes(prompt))
      .map(([native]) => native)
      .sort((a, b) => a - b);
    return { ...placed, front };
  }

  /**
   * The last entry the request after a rewind to `branchPoint` shares with this
   * one: `branchPoint`. When the prompt has changed since, that takes a front
   * that stays as it is; the jump then says so (`placeSystem`).
   */
  #keptUntil(branchPoint: string): string {
    const sent = this.#sent;
    const at = sent.findIndex((e) => e.id === branchPoint);
    const { compat } = this.#model ?? {};
    // Any other model has every change in its front already.
    if (
      at < 0 ||
      !(compat as { supportsMidConvoSystemMessages?: boolean } | undefined)
        ?.supportsMidConvoSystemMessages
    ) {
      return branchPoint;
    }
    const last = this.#arrange(sent);
    // The next request, as far as it is known now.
    const summary: Message = { role: "user", content: "", timestamp: 0 };
    const next = this.#arrange([
      ...sent.slice(0, at + 1),
      { id: "", native: -1, messages: [summary], jump: { front: last.front } },
      ...sent.slice(at + 1).map((e) => ({
        ...e,
        messages: e.messages.filter((m) => m.role === "system"),
      })),
    ]);
    const end = next.messages.indexOf(summary);
    const kept = next.messages.slice(0, end);
    if (!kept.every((m, i) => sameMessage(m, last.messages[i]))) {
      return branchPoint;
    }
    const size = (messages: readonly Message[]) =>
      messages.reduce((n, m) => n + this.#tokens(m), 0);
    if (size(kept) < KEPT_PER_CHANGE * size(next.messages.slice(end + 1))) {
      return branchPoint;
    }
    this.#stays = { at: branchPoint, front: last.front };
    return branchPoint;
  }

  #tokens(message: Message): number {
    return message.role === "system"
      ? JSON.stringify([message.content, message.sections, message.toolsAdded])
          .length / 4
      : this.#kit.estimateTokens(message);
  }

  /** The body to send instead, or undefined. */
  beforeProviderRequest(payload: unknown): Promise<unknown> {
    return this.#safely("marking the anchor", async () => {
      this.#stays = undefined;
      const event = {
        payload,
        keptUntil: (branchPoint: string) => this.#keptUntil(branchPoint),
      };
      await this.#emit("before_provider_request", event);
      return event.payload === payload ? undefined : event.payload;
    });
  }

  /** A reply, before it is stored: keeps the run open when the core takes it. */
  afterResponse(message: Message, door: TaskDoor): Promise<void> {
    return this.#safely("reading a reply", async () => {
      if (message.role !== "assistant") return;
      this.#signal = door.signal;
      await this.#readModel(door, message);
      await this.#emit("message_end", { message });
      if (
        message.stopReason !== "toolUse" &&
        !this.#letFail &&
        this.#core.takesTurn(this.#mirror.sm, message, this.#model)
      ) {
        hideReply(message);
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
    if (callId.startsWith(TURN_CALL_PREFIX)) {
      return Promise.resolve({ content: [], details: null });
    }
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
        await door.submit({
          type: "continue",
          requestId: `tree-continue:${crypto.randomUUID()}`,
        });
        return;
      }
      this.#resumed = undefined;
      this.#settledHere = true;
      await this.#readFolderWait();
      await this.#emit("agent_settled", { aborted });
      await this.#save(door);
    }) as Promise<void>;
  }

  // -- a person in the tree --------------------------------------------------

  readonly #said: Said = (entry) => {
    if (!this.#host.said) return undefined;
    const input = this.#mirror.input(entry.id);
    const { content } =
      (entry as { message?: { content?: unknown } }).message ?? {};
    return (
      (input && this.#host.said(input, content)) ??
      // What is mentioned is not everyone's to read.
      (isWrapped(content) ? UNTOLD : undefined)
    );
  };

  /** The chat's tree. During a run it is as new as the last request. */
  tree(
    filter: TreeFilter,
    search: string,
  ): Promise<
    TreeView & {
      /** Picking `here` moves nothing. */
      stay: boolean;
      /** The chat stands at `here` itself, not somewhere after it. */
      exact: boolean;
    }
  > {
    return this.#locked(async () => {
      await this.#refresh();
      const { sm } = this.#mirror;
      const view = treeView(sm, filter, search, this.#said, (id) =>
        this.#mirror.namedAt(id),
      );
      const entry = view.here === null ? undefined : sm.getEntry(view.here);
      const stay =
        entry !== undefined && sameplace(sm, pick(entry, this.#said).target);
      const exact = view.here !== null && sameplace(sm, view.here);
      const rows = view.rows.map((row) => {
        const drawn = this.#mirror.drawnAt(row.id);
        return drawn ? { ...row, drawn } : row;
      });
      return { ...view, rows, stay, exact };
    });
  }

  /**
   * Where the chat stands, in the transcript's own entry ids: the tree's own
   * `here` (the entry treeView shows at the tip of the active branch), moved to
   * the Durable entry the chat draws it on. Only that entry is looked for: the
   * row list `tree` builds would answer the same id and nothing else. The
   * default filter is the chat's own (what Pi Roam draws); pi's treeFilterMode
   * narrows only the pane's rows, so it must not move the place a foot is
   * judged by.
   */
  place(): Promise<string | null> {
    return this.#locked(async () => {
      await this.#refresh();
      const here = hereOf(this.#mirror.sm);
      const native = here === null ? undefined : this.#mirror.nativeOf(here);
      return native === undefined ? null : String(native);
    });
  }

  /**
   * The tree's name for an entry: a transcript hands its Durable entry's number (the foot's own control,
   * cad0p/pc-tenant patch 0251), and every move names entries as pi's text ("d12").
   */
  piId(id: string): string {
    return /^\d+$/.test(id) ? this.#mirror.piIdOf(Number(id)) : id;
  }

  /** The full text of an entry, to copy. */
  textOf(id: string): Promise<string | undefined> {
    return this.#locked(async () => {
      const entry = this.#mirror.sm.getEntry(id);
      return entry && copyText(entry, this.#said);
    });
  }

  /**
   * The chat for a download, in pieces: `jsonl` is pi's session file of the
   * branch the chat stands on, else what pi's export page reads, {header,
   * leafId, entries} as JSON without its last brace: the browser adds the
   * `tools` of all pieces, and gives the `notes` to Pi Roam's own part of the
   * page. The next pieces ask for the chat the first one found, so one that
   * goes on meanwhile changes nothing.
   */
  async exported(
    ask: ExportAsk,
    draw: DrawCall,
    reader: ExportReader,
  ): Promise<ExportPiece> {
    // Only reading takes a place in the queue: the rest may wait for a machine.
    const { all, now } = await this.#locked(async () => {
      await this.#refresh();
      const { sm } = this.#mirror;
      return { all: sm.getEntries(), now: sm.getLeafId() };
    });
    const { sm } = this.#mirror;
    const start: ExportPlace = {
      leaf: now,
      end: all.length,
      entry: 0,
      at: 0,
    };
    const from = ask.from ?? start;
    const { leaf } = from;
    const entries = all.slice(0, from.end);
    const cleaner = new Cleaner(
      this.#mirror,
      all,
      entries.length,
      reader,
      ask.jsonl,
    );
    // The mirror's own header has the time of the replay.
    const timestamp = entries[0]?.timestamp ?? new Date().toISOString();
    const header = { ...sm.getHeader(), timestamp };
    // pi's own name for the file.
    const name = `pi-session-${timestamp.replace(/[:.]/g, "-")}_${header.id}`;
    if (ask.jsonl) {
      const branch: SessionEntry[] = [];
      for (const entry of leaf === null ? [] : sm.getBranch(leaf))
        branch.push((await cleaner.clean(entry)).entry);
      const whole = this.#kit.serializeBranch({
        getSessionId: () => sm.getSessionId(),
        getCwd: () => sm.getCwd(),
        getBranch: () => branch,
      });
      const { size = whole.length } = from;
      // What the person may read has changed between two pieces.
      if (size !== whole.length) throw new Error("the chat's file changed");
      const text = cut(whole, from.at, PIECE_MAX);
      const at = from.at + text.length;
      return at < size
        ? { name, text, next: { ...from, at, size } }
        : { name, text };
    }
    const asides = asidesByEntry(this.#mirror);
    const noteOf = (id: string, note?: Note) => {
      const after = asides.get(id);
      return note || after
        ? `${JSON.stringify(id)}:${JSON.stringify({ ...note, after })},`
        : "";
    };
    const first = ask.from === undefined;
    let text = first
      ? `{"header":${JSON.stringify(header)},"leafId":${JSON.stringify(leaf)},"entries":[`
      : "";
    let notes = first ? noteOf("") : "";
    const results = new Map<string, ToolResultPart>();
    for (const entry of entries) {
      if (entry.type === "message" && entry.message.role === "toolResult")
        results.set(entry.message.toolCallId, entry.message);
    }
    let tools = "";
    let { entry: index, at } = from;
    while (
      index < entries.length &&
      text.length + tools.length + notes.length < PIECE_MAX
    ) {
      const { entry, note } = await cleaner.clean(
        entries[index] as SessionEntry,
      );
      const whole = (index === 0 ? "" : ",") + JSON.stringify(entry);
      if (at === 0) {
        for (const drawn of drawCalls(entry, results, draw))
          tools += (tools && ",") + drawn;
      }
      if (at < whole.length) {
        const part = cut(whole, at, PIECE_MAX);
        text += part;
        at += part.length;
        if (at < whole.length) break;
      }
      // `at` goes on into the entry's note.
      const beside = noteOf(entry.id, note);
      const part = cut(beside, at - whole.length, PIECE_MAX);
      notes += part;
      at += part.length;
      if (at < whole.length + beside.length) break;
      index++;
      at = 0;
    }
    return index < entries.length
      ? { name, text, tools, notes, next: { ...from, entry: index, at } }
      : { name, text: `${text}]`, tools, notes };
  }

  /** Name an entry, or take its name away. */
  async setLabel(id: string, label: string | undefined): Promise<boolean> {
    const named = await this.#locked(async () => {
      await this.#refresh();
      const { sm } = this.#mirror;
      if (!sm.getEntry(id)) return false;
      sm.appendLabelChange(id, label);
      await this.#saveOutside();
      return true;
    });
    if (named && label?.startsWith("anchor:")) void this.#storeAfterAll();
    return named;
  }

  /**
   * The branch may have an anchor to rewind to now: an idle timer that wasn't stored is, if its time is still to come.
   * Whether it pays isn't asked again: one stored for nothing costs one short start of the chat.
   */
  #storeAfterAll() {
    return this.#safely("storing the idle timer", async () => {
      let due = this.#idleUnstored;
      if (due !== undefined) {
        this.#idleUnstored = undefined;
        this.#idleDue = due;
      } else if (!this.#settledHere && !this.#running) {
        due = (await this.#idleSinceReply())?.due;
      }
      if (due !== undefined && due > Date.now()) void this.#store(due);
    });
  }

  /** Read what is new; during a run its hooks do that, in pi's order. */
  async #refresh(): Promise<void> {
    if (this.#running && this.#started) return;
    const door = await this.#host.chat(this.id);
    if (door) await this.#sync(door);
  }

  /**
   * Go to another point of the tree, as pi's /tree does: the agent reads only
   * what is up to it. The caller has stopped a run; this waits for its end.
   * With a summary the move is a task that goes on without the caller.
   */
  async goTo(
    id: string,
    options: {
      summarize: boolean;
      instructions?: string;
      /** Ends the wait, not the move. */
      signal: AbortSignal;
    },
  ): Promise<MoveAnswer> {
    const { summarize, instructions, signal } = options;
    if (await this.moving()) return { kind: "refused", why: "moving" };
    const until = Date.now() + STOP_WAIT_MS;
    // Outside the queue: the run's last hooks need it.
    while (await this.working()) {
      if (Date.now() > until) return { kind: "refused", why: "working" };
      await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
    }
    const door = await this.#host.chat(this.id);
    if (!door) return { kind: "refused", why: "working" };
    if (!summarize) return await this.#locked(() => this.#go(door, id));
    const place = await this.#locked(() => this.#placeOf(door, id));
    if ("kind" in place) return place;
    // Its summary has what this leaves.
    await door.stopCompaction();
    const task = await door.startMove({ id, instructions });
    return task === undefined
      ? { kind: "refused", why: "working" }
      : await this.#moveEnd(task, signal);
  }

  /** The move whose summary is being written, for any page that looks. */
  async moving(): Promise<{ id: string; task: number } | undefined> {
    return await (await this.#host.chat(this.id))?.moving();
  }

  /** How that move ends, for a page opened meanwhile; undefined without one. */
  async moveEnd(signal: AbortSignal): Promise<MoveAnswer | undefined> {
    const under = await this.moving();
    return under && (await this.#moveEnd(under.task, signal));
  }

  /** Stop the summary that is being written: the chat stays where it is. */
  async cancelMove(): Promise<void> {
    const door = await this.#host.chat(this.id);
    const under = await door?.moving();
    if (under) await door?.cancelMove(under.task);
  }

  async #moveEnd(task: number, signal: AbortSignal): Promise<MoveAnswer> {
    const door = await this.#host.chat(this.id);
    if (!door) throw new Error("the chat is closing");
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      door.moveEnd(task).then(resolve, reject);
    });
  }

  /** A run is under way, or one waits to start. */
  async working(): Promise<boolean> {
    if (this.#running) return true;
    return (await (await this.#host.chat(this.id))?.running()) ?? false;
  }

  /** The place `id` means, or the answer when there is nowhere to go. */
  async #placeOf(
    door: ChatDoor,
    id: string,
  ): Promise<
    | MoveAnswer
    | { entry: SessionEntry; target: string | null; answer: { text?: string } }
  > {
    await this.#sync(door);
    if (this.#mirror.dirty) {
      await this.#save(door);
      await this.#sync(door);
    }
    const { sm } = this.#mirror;
    const entry = sm.getEntry(id);
    if (!entry) return { kind: "refused", why: "gone" };
    const { target, text } = pick(entry, this.#said);
    const answer = text === undefined ? {} : { text };
    if (sameplace(sm, target)) return { kind: "already", ...answer };
    return { entry, target, answer };
  }

  /** A move with a summary, in the task that holds the chat (move-task.ts). */
  async summarizeAndGo(order: MoveOrder, hold: MoveHold): Promise<MoveAnswer> {
    const door = await this.#opened();
    const from = await this.#locked(async () => {
      const place = await this.#placeOf(door, order.id);
      if ("kind" in place) return place;
      await this.#readModel(door);
      return { ...place, leaf: this.#mirror.sm.getLeafId() };
    });
    if ("kind" in from) return from;
    // Pi Roam sends only under the name it lists a model by; #model has
    // the kind of provider, which it counts the usage under.
    const model = (await door.model())?.model;
    if (!model) return { kind: "failed", error: "No model available" };
    // Outside the queue: a page may read the tree meanwhile.
    const made = await this.#kit.summarizeBranch(
      this.#mirror.sm,
      from.leaf,
      from.target,
      {
        model,
        stream: door.stream,
        signal: hold.signal,
        instructions: order.instructions,
      },
    );
    if (made && "aborted" in made) return { kind: "cancelled" };
    if (made && "error" in made) return { kind: "failed", error: made.error };
    if (made?.usage) await door.recordUsage(this.#model ?? model, made.usage);
    return await this.#locked(() =>
      this.#go(door, order.id, { hold, summary: made }),
    );
  }

  /** The chat's door; after a restart the harness may still be opening. */
  async #opened(): Promise<ChatDoor> {
    const until = Date.now() + STOP_WAIT_MS;
    for (;;) {
      const door = await this.#host.chat(this.id);
      if (door) return door;
      if (Date.now() > until) throw new Error("the chat did not open");
      await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
    }
  }

  /** Write the move. */
  async #go(
    door: ChatDoor,
    id: string,
    summarized?: {
      hold: MoveHold;
      summary:
        | Exclude<BranchSummary, { aborted: true } | { error: string }>
        | undefined;
    },
  ): Promise<MoveAnswer> {
    const { hold, summary } = summarized ?? {};
    const { sm } = this.#mirror;
    for (let attempt = 0; attempt < MOVE_TRIES; attempt++) {
      if (!hold && (this.#running || (await door.running()))) break;
      const place = await this.#placeOf(door, id);
      if ("kind" in place) return place;
      // Its summary has what this leaves. One that ended meanwhile is read first.
      if (await door.stopCompaction()) continue;
      const { entry, target } = place;
      const moved: MoveAnswer = { kind: "moved", ...place.answer };
      const leaf = sm.getLeafId();
      const back = leaf !== null && sm.getBranch(leaf).some((e) => e.id === id);
      const { last } = this.#mirror;
      let written = false;
      await this.#mirror
        .move(
          {
            target,
            summary,
            line: (left) =>
              moveLine(entry, {
                said: this.#said,
                back,
                left,
                summary: summary?.summary,
              }),
          },
          async (change) => {
            const write = (tx: EntryWriter) =>
              change(
                async (draft) => (await tx.appendEntry(this.id, draft)).id,
              );
            written = hold
              ? await hold.commitAfter(last, write, moved)
              : await door.commitAfter(last, write);
            if (!written) throw new Error(LATE);
          },
        )
        .catch((error: unknown) => {
          if (written || (error as Error).message !== LATE) throw error;
        });
      if (!written) continue;
      // With a summary its task does that, when it lets the chat go.
      if (!hold) await door.sendWaiting();
      void this.#storeAfterAll();
      return moved;
    }
    return { kind: "refused", why: "working" };
  }

  /** The tool as the core registers it, for the app's tool list. */
  get tool(): CoreTool {
    if (!this.#tool) throw new Error("the core registered no tool");
    return this.#tool as unknown as CoreTool;
  }

  /** Starts nothing by itself from now on. */
  retire(): void {
    this.#retired = true;
  }

  /** Forget the chat: its timers, and what the core keeps of it. */
  async close(): Promise<void> {
    await this.#safely("closing", async () => {
      await this.#emit("session_shutdown", {});
    });
  }
}

export type { ChatDoor };
