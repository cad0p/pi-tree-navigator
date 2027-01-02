/** What an app gives the extension: bb (index.ts) and Pi Roam (../worker.ts). */

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { MoveAnswer } from "./chat.ts";
import type { NativeDraft, NativeEntry, StoredInput } from "./mirror.ts";
import type { CacheTouch } from "./warming.ts";

/** A chat's model, and the provider name the person's settings know it by. */
export interface ChatModel {
  readonly model: Model<Api>;
  readonly account: string;
  /**
   * The provider as the app's model reference names it. Pi Roam holds a provider's own id there (a
   * thing's id, not the kind of API a reply is stamped with nor the name a person reads in Settings),
   * and a request's model is that same key - so it is what a warming record of this chat's prompt
   * cache has to equal (warming.ts, `cacheTouchedAt`). Undefined where an app names its models
   * another way: no comparison then, and today's rule counts.
   */
  readonly refProvider?: string | undefined;
}

/** A move with a summary, as the person asked for it. */
export interface MoveOrder {
  /** The entry picked. */
  readonly id: string;
  readonly instructions?: string;
}

/** One commit's writes, as pi-durable's Tx offers them. */
export interface EntryWriter {
  appendEntry(
    conversationId: number,
    draft: NativeDraft,
  ): Promise<{ readonly id: number }>;
}

/** A chat from outside its tasks. */
export interface ChatDoor {
  /** Entries with an id above `after`, oldest first. */
  entries(after: number): Promise<readonly NativeEntry[]>;
  commit(change: (tx: EntryWriter) => Promise<void>): Promise<unknown>;
  /** The same, or false and nothing written when an entry came after `last`. */
  commitAfter(
    last: number,
    change: (tx: EntryWriter) => Promise<void>,
  ): Promise<boolean>;
  /** A model request outside a run, through the app's accounts. */
  readonly stream: StreamFn;
  /** Count what such a request cost with the chat's own. */
  recordUsage(model: Model<Api>, usage: Usage): Promise<void>;
  /** Start a run: with a message of ours, or on the context as it is. */
  submit(
    draft:
      | {
          type: "input";
          requestId: string;
          content: unknown;
          entry: { kind: string; data: unknown };
        }
      | { type: "continue"; requestId: string },
  ): Promise<unknown>;
  /** A live run, or input waiting for one. */
  busy(): Promise<boolean>;
  /** A live run. Input also waits without one, after a summary that failed. */
  running(): Promise<boolean>;
  /** A compaction in the background: it shortens the chat, though no run waits for it. */
  compacting(): Promise<boolean>;
  /** Stop a compaction in the background; false when there is none. */
  stopCompaction(): Promise<boolean>;
  /** The move whose summary is being written. */
  moving(): Promise<(MoveOrder & { readonly task: number }) | undefined>;
  /**
   * Start a move with a summary as a task of the chat (move-task.ts), and
   * answer its id; undefined when a run came first.
   */
  startMove(order: MoveOrder): Promise<number | undefined>;
  /** How the move of `task` ended. */
  moveEnd(task: number): Promise<MoveAnswer>;
  /** Stop the summary of `task`; the chat stays where it is. */
  cancelMove(task: number): Promise<void>;
  /** Send what still waits after a summary that failed: the chat has moved. */
  sendWaiting(): Promise<void>;
  /** Wake the chat's idle timer at `due` also after a restart (chat.ts, `wake`). */
  wakeAt(due: number): Promise<void>;
  model(): Promise<ChatModel | undefined>;
}

export interface TreeHost {
  chat(id: number): Promise<ChatDoor | undefined>;
  /** Holds tree-navigator.json and background-work.json, as pi's agent folder. */
  readonly agentDir: string;
  /** The person's pi settings (settings.json). */
  settings(): Record<string, unknown>;
  readEnv(name: string): string | undefined;
  /**
   * When this process started, in an app whose plugin updates don't end it:
   * the prompt cache's refreshes live as long as the process (chat.ts,
   * `cacheExpired`). Without it each start counts as a restart.
   */
  readonly processStartedAt?: number | undefined;
  /**
   * When a request of this chat was last answered from its prompt cache, in an
   * app whose warming goes on over a restart (pc-cache-warming writes it beside
   * its kept request; see warming.ts). The stored idle rewind reads it to know
   * whether the entry it waited for is still there, whatever the restarts did.
   * An app without such a warming leaves this out: today's rule counts then.
   */
  cacheTouchedAt?(id: number): Promise<CacheTouch | undefined>;
  /** Provider account -> the provider it is an account of. */
  aliases?(): Readonly<Record<string, string>>;
  /**
   * The text of a settings file in the `.pi` of the chat's folder; undefined
   * when there is none, or the person hasn't let that folder bring settings.
   * An app without that question leaves this out: no folder's settings count.
   */
  folderFile?(
    id: number,
    name: "tree-navigator.json" | "background-work.json",
  ): Promise<string | undefined>;
  /**
   * What other plugins tell the model after a rewind: `shown` are the texts of
   * the user's side that the chat still has. `from` names who says it. The
   * rewind waits for the answer.
   */
  rewound?(
    id: number,
    shown: readonly string[],
  ): Promise<readonly { readonly from: string; readonly text: string }[]>;
  /** A chat without a person: no notices, and no idle rewind but with the mode "always". */
  isSubagent(id: number): Promise<boolean>;
  /** What the person typed, where the app stores more around it. */
  said?(input: StoredInput, content: unknown): string | undefined;
  /** Whether an entry of another writer is something the person sent. */
  isPersonInput(entry: NativeEntry): boolean;
  notify(id: number, text: string, level: "info" | "warning" | "error"): void;
  log(message: string): void;
}
