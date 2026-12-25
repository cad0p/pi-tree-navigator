/** What an app gives the extension: bb (index.ts) and Pi Roam (../worker.ts). */

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { NativeDraft, NativeEntry, StoredInput } from "./mirror.ts";

/** A chat's model, and the provider name the person's settings know it by. */
export interface ChatModel {
  readonly model: Model<Api>;
  readonly account: string;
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
  /** Have the chat's model at hand when no run has started in this process. */
  findModel(): Promise<void>;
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
  /** Stop a compaction in the background; false when there is none. */
  stopCompaction(): Promise<boolean>;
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
  /** Provider account -> the provider it is an account of. */
  aliases?(): Readonly<Record<string, string>>;
  /** Background work that can still wake this chat: timers, agents. */
  pendingWork(id: number): Promise<number>;
  /** Whether the person trusts a chat's folder, so its own settings count. */
  isFolderTrusted(folder: string): Promise<boolean>;
  /** A chat without a person: no notices, and no idle rewind. */
  isSubagent(id: number): Promise<boolean>;
  /** What the person typed, where the app stores more around it. */
  said?(input: StoredInput, content: unknown): string | undefined;
  /** Whether an entry of another writer is something the person sent. */
  isPersonInput(entry: NativeEntry): boolean;
  notify(id: number, text: string, level: "info" | "warning" | "error"): void;
  log(message: string): void;
}
