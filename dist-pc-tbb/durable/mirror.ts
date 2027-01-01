/**
 * A pi session beside a pi-durable conversation, in memory only.
 *
 * The core (extensions/navigate-tree/core.ts) works on pi's SessionManager: a
 * tree with labels, branch summaries and context edits. pi-durable keeps a flat
 * list of entries with a head marker and edits. This file replays the list into
 * a real SessionManager and writes what the core adds back as entries of the
 * conversation, so the conversation stays the only stored copy: drop the mirror
 * and the next replay gives the same tree.
 *
 * Entry ids: "d<n>" is Durable entry n ("d<n>.<i>" when it holds several
 * messages). What the core wrote keeps pi's own id inside data.pi.
 */
import { createHash } from "node:crypto";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type {
  BranchSummaryEntry,
  SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  LABEL_PREFIX,
  TOOL_NAME,
} from "../extensions/navigate-tree/helpers.ts";
import { type Line, type LineSource, lineOf, rewindLine } from "./lines.ts";
import type { Drawn } from "./tree.ts";

/** The kinds this extension writes. */
export const KINDS = {
  /** A label on an entry: an anchor. */
  label: "tree.label",
  /** A note only the extension reads (pi's custom entry). */
  note: "tree.note",
  /** A message the model reads (pi's custom message). */
  message: "tree.message",
  /** Edits of earlier entries. */
  edit: "tree.edit",
  /** Moves the context's start back, when a compaction came after the anchor. */
  start: "tree.start",
  /** The summary of a rewind; its edits leave the collapsed entries out. */
  rewind: "tree.rewind",
  /** A person went to another point of the tree, with or without a summary. */
  move: "tree.move",
  /** A person's message that arrived during a rewind, repeated after it. */
  again: "tree.again",
  /** A line for the person only: what pi's terminal shows as a notice. */
  notice: "tree.notice",
} as const;

/** Pi Roam draws each as a message of its own; an answer only when it has words. */
const MESSAGES = new Set(["pi.harness.input", "pi.user", "pi.sessions.chat"]);
/** Drawn between two messages, where no link of Pi Roam's can lead. */
const BETWEEN = new Set([
  "pi.assistant",
  "pi.tool-result",
  "pi.compaction",
  "pi.reset",
]);

/** The hidden call that keeps a run open for the core (see chat.ts). */
export const TURN_CALL_PREFIX = "tree-turn-";

export interface NativeEdit {
  readonly target: number;
  readonly action: "omit" | "replace";
  readonly messages?: readonly Message[];
}

/** pi-durable's EntryRecord, as far as it is read here. */
export interface NativeEntry {
  readonly id: number;
  readonly kind: string;
  readonly model?: readonly Message[];
  readonly data?: unknown;
  readonly head?: number;
  readonly edits?: readonly NativeEdit[];
  /** The run that wrote it, or that took it from the queue. */
  readonly byTaskId?: number;
}

/** pi-durable's ContextView: what the model reads of each entry, edits applied. */
export interface NativeView {
  readonly entries: readonly NativeEntry[];
  /** In the order of `entries`. */
  readonly contributions: readonly (readonly Message[])[];
  /** All of them as they go out, a tool's results behind its call. */
  readonly messages: readonly Message[];
}

/** pi-durable's EntryDraft. */
export interface NativeDraft {
  readonly kind: string;
  readonly model?: readonly Message[];
  readonly data?: unknown;
  readonly head?: number | "self";
  readonly edits?: readonly NativeEdit[];
}

/** One commit of the conversation: `append` places a draft and gives its id. */
export type MirrorCommit = (
  change: (append: (draft: NativeDraft) => Promise<number>) => Promise<void>,
) => Promise<unknown>;

/** pi's functions the mirror needs. */
export interface MirrorKit {
  createSession(cwd: string, id: string): SessionManager;
  convertToLlm(messages: never[]): Message[];
  sessionEntryToContextMessages(entry: SessionEntry): unknown[];
}

/** Another writer's message as it was stored: who sent it is in `data`. */
export interface StoredInput {
  readonly kind: string;
  readonly data?: unknown;
  /** When it was placed in the chat, in milliseconds. */
  readonly placedAt: number;
  /**
   * It was sent no earlier than this. One that may have waited in the queue
   * has the time of the newest input that surely did not: Durable keeps no
   * other.
   */
  readonly sentAfter: number;
}

/** What a person said to the other people in the chat; the model has no such entry. */
export interface Aside {
  /** The pi entry the chat stood on; null is its start. */
  readonly after: string | null;
  readonly author: unknown;
  readonly said: string;
  /** In milliseconds. */
  readonly sentAt: number;
}

/** Pi Roam's kind of such a message. */
const ASIDE_KIND = "pi.sessions.chat";

/** A move to `target`, or before the first entry with null. */
export interface Move {
  readonly target: string | null;
  /** The mark in the chat, given how many messages the agent no longer sees. */
  line(left: number): Line;
  readonly summary?: Pick<BranchSummaryEntry, "summary" | "details" | "usage">;
}

type PiEntry = SessionEntry & Record<string, unknown>;
type RawManager = { _appendEntry(entry: PiEntry): void };

/** Kept in the jump's own entry: every later request must start alike. */
const PROMPT_FRONT = "promptFront";

/** The Durable entries whose system messages lead the request after this jump. */
export function promptFront(entry: {
  readonly details?: unknown;
}): readonly number[] | undefined {
  const front = record(entry.details)?.[PROMPT_FRONT];
  return Array.isArray(front) && front.length > 0 ? front : undefined;
}

const OWN = new Set<string>(Object.values(KINDS));
const EPOCH = new Date(0).toISOString();

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A JSON copy: Durable refuses undefined members, and freezes what it stores. */
function json<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** An entry's data: pi's entry without what `model` already holds, and its line. */
export function dataOf(
  entry: LineSource & Record<string, unknown>,
  ...inModel: string[]
): unknown {
  const pi = Object.fromEntries(
    Object.entries(entry).filter(([key]) => !inModel.includes(key)),
  );
  return json({ pi, line: lineOf(entry) });
}

/**
 * Turn a reply into a tool round of one hidden call. The call carries the
 * reply's stop reason and content, so a chat does not show a summary twice.
 */
export function hideReply(message: AssistantMessage): void {
  const id = `${TURN_CALL_PREFIX}${message.stopReason}-${crypto.randomUUID().slice(0, 8)}`;
  const content = message.content.filter((part) => part.type !== "toolCall");
  message.content = [
    {
      type: "toolCall",
      id,
      name: TOOL_NAME,
      arguments: { action: "list", content: json(content) as never },
    },
  ];
  message.stopReason = "toolUse";
}

/** The reply behind a hidden call; any other message as it is. */
export function realMessage(message: Message): Message {
  if (message.role !== "assistant") return message;
  const call = message.content.find(
    (part) => part.type === "toolCall" && part.id.startsWith(TURN_CALL_PREFIX),
  );
  if (call?.type !== "toolCall") return message;
  const stopReason = call.id.slice(TURN_CALL_PREFIX.length).split("-")[0];
  return {
    ...message,
    content: call.arguments.content as unknown as AssistantMessage["content"],
    stopReason: stopReason as AssistantMessage["stopReason"],
  };
}

const OMITTED = "omit";

/** What an edit leaves of its entry, to compare two edits. */
function formOf(edit: NativeEdit): string {
  return edit.action === "omit"
    ? OMITTED
    : createHash("sha256")
        .update(JSON.stringify(edit.messages ?? []))
        .digest("base64");
}

/** One content that says what several messages say. */
function joined(messages: readonly Message[]): Message["content"] {
  const [first] = messages;
  if (first && messages.length === 1) return first.content;
  return messages.flatMap(({ content }) =>
    typeof content === "string"
      ? [{ type: "text" as const, text: content }]
      : content.filter((part) => part.type === "text" || part.type === "image"),
  );
}

/**
 * What an edit leaves of one part of its entry. It may hold more messages than
 * the entry had: the last part gets all the rest, as pi's edit has one content.
 */
function partOf(
  edit: NativeEdit,
  at: number,
  parts: readonly string[],
): readonly Message[] {
  if (edit.action === "omit") return [];
  const end = at === parts.length - 1 ? undefined : at + 1;
  return (edit.messages ?? []).slice(at, end);
}

type ContextEdit = Extract<SessionEntry, { type: "context_edit" }>;

/** Text of a stored message's content. */
function contentOf(message: Message | undefined): unknown {
  return message?.content ?? "";
}

export class Mirror {
  readonly sm: SessionManager;
  readonly #kit: MirrorKit;
  /** The newest Durable entry read or written. */
  #last = 0;
  readonly #ownWrites = new Set<number>();
  /** Durable entry behind a pi entry, and the pi entries of a Durable one. */
  readonly #nativeOf = new Map<string, number>();
  readonly #partsOf = new Map<number, string[]>();
  /** Every Durable entry with a model, for the edits of a rewind. */
  readonly #withModel: { id: number; head: boolean }[] = [];
  readonly #omitted = new Set<number>();
  /** Every edited Durable entry, with what its newest edit leaves of it. */
  readonly #edited = new Map<number, string>();
  /**
   * The newest edit another writer made of an entry. It stands wherever the
   * chat goes in the tree, as pi-durable has it: an app moves its text to
   * another place that way, or takes out what may not be read any more.
   */
  readonly #given = new Map<number, { edit: NativeEdit; by: number }>();
  /** The Durable entry of each of our own edits. */
  readonly #editBy = new Map<string, number>();
  /** Another writer's message, by the pi entry id of each of its messages. */
  readonly #inputs = new Map<string, StoredInput>();
  /** The newest input that waited for nothing, when it came, and when the one before it did. */
  #began = { id: "", at: -Infinity, before: -Infinity };
  /**
   * Nothing for the model since an answer that ended well: only then is the
   * queue surely empty. A run that failed keeps it.
   */
  #atRest = true;
  readonly #asides: Aside[] = [];
  readonly #heads: { id: number; head: number }[] = [];
  /** The model messages of another writer's compaction, by its pi entry id. */
  readonly #foreign = new Map<string, readonly Message[]>();
  /** When each named entry got its name, in milliseconds. */
  readonly #named = new Map<string, number>();
  /** The Durable entries a person can be shown in the chat, oldest first. */
  readonly #drawn: number[] = [];
  /** The ones drawn between two of those. */
  readonly #between = new Set<number>();
  #out: PiEntry[] = [];
  #replaying = false;
  #touched = false;

  constructor(
    kit: MirrorKit,
    cwd: string,
    id: string,
    /** The entries that lead the request after a rewind to this one (`promptFront`). */
    frontAt: (branchPoint: string) => readonly number[] | undefined = () =>
      undefined,
  ) {
    this.#kit = kit;
    this.sm = kit.createSession(cwd, id);
    const raw = this.sm as unknown as RawManager;
    const append = raw._appendEntry;
    raw._appendEntry = (entry) => {
      const front =
        !this.#replaying && entry.type === "branch_summary" && entry.parentId
          ? frontAt(entry.parentId)
          : undefined;
      if (front) {
        entry.details = { ...record(entry.details), [PROMPT_FRONT]: front };
      }
      append.call(this.sm, entry);
      if (!this.#replaying) {
        if (entry.type === "label") this.#name(entry.targetId, entry.timestamp);
        this.#out.push(entry);
        this.#mark(entry.type);
      }
    };
  }

  /** The newest Durable entry the mirror holds. */
  get last(): number {
    return this.#last;
  }

  /** Whether the core has changed what the model reads: then its context goes out. */
  get touched(): boolean {
    return this.#touched;
  }

  get dirty(): boolean {
    return this.#out.length > 0;
  }

  /** The Durable entry behind a pi entry. */
  nativeOf(piId: string): number | undefined {
    return this.#nativeOf.get(piId);
  }

  /** The system message of a Durable entry, also of one the chat has left. */
  systemOf(native: number): Message | undefined {
    for (const id of this.#partsOf.get(native) ?? []) {
      const entry = this.sm.getEntry(id);
      if (entry?.type === "message" && entry.message.role === "system") {
        return entry.message;
      }
    }
    return undefined;
  }

  /** The pi entry of a Durable one, the last if there are several. */
  piIdOf(native: number): string {
    return this.#partsOf.get(native)?.at(-1) ?? "d" + native;
  }

  /**
   * The stored form of a pi entry another writer made. A message repeated
   * after a rewind has its original's: on its own it is only what the model
   * reads, and that holds more than the person said.
   */
  input(piId: string): StoredInput | undefined {
    const own = this.#inputs.get(piId);
    if (own || this.#inputs.size === 0) return own;
    const content = this.#userContent(piId);
    if (content === undefined) return undefined;
    for (const [id, input] of this.#inputs) {
      if (this.#userContent(id) !== content) continue;
      this.#inputs.set(piId, input);
      return input;
    }
    return undefined;
  }

  /** The content of a user message, to compare. */
  #userContent(piId: string): string | undefined {
    const entry = this.sm.getEntry(piId);
    return entry?.type === "message" && entry.message.role === "user"
      ? JSON.stringify(entry.message.content)
      : undefined;
  }

  /** What people said to each other, oldest first. */
  get asides(): readonly Aside[] {
    return this.#asides;
  }

  #mark(type: string): void {
    if (
      type === "custom_message" ||
      type === "context_edit" ||
      type === "branch_summary" ||
      type === "message"
    ) {
      this.#touched = true;
    }
  }

  /** The texts of the user's side that the model gets, each once, where it stands last: other writers' edits stand wherever the chat goes. */
  shown(): string[] {
    const texts = this.sm
      .buildSessionProjection()
      .entries.flatMap(({ sourceEntry, messages }) => {
        const given = this.#given.get(this.nativeOf(sourceEntry.id) ?? -1);
        const now: readonly (typeof messages)[number][] =
          given?.edit.action === "omit"
            ? []
            : (given?.edit.messages ?? messages);
        return now;
      })
      .flatMap((message) => {
        if (message.role !== "user" && message.role !== "custom") return [];
        const { content } = message;
        if (typeof content === "string") return [content];
        return content.flatMap((part) =>
          part.type === "text" ? [part.text] : [],
        );
      });
    return [...new Set(texts.reverse())].reverse();
  }

  /**
   * Add the entries that are new since the last call, oldest first. Returns the
   * ones another writer made; `compacted` says one of them started a new context.
   */
  replay(entries: readonly NativeEntry[]): {
    added: NativeEntry[];
    compacted: boolean;
  } {
    const added: NativeEntry[] = [];
    let compacted = false;
    this.#replaying = true;
    try {
      for (const entry of entries) {
        if (entry.id <= this.#last) continue;
        this.#last = entry.id;
        if (this.#ownWrites.has(entry.id)) continue;
        if (OWN.has(entry.kind)) this.#replayOwn(entry);
        else {
          added.push(entry);
          if (this.#replayForeign(entry)) compacted = true;
        }
        this.#noteNative(entry);
      }
    } finally {
      this.#replaying = false;
    }
    return { added, compacted };
  }

  #noteNative(entry: {
    id: number;
    kind: string;
    data?: unknown;
    model?: readonly Message[];
    head?: number;
    edits?: readonly NativeEdit[];
  }): void {
    const { id, kind } = entry;
    const words =
      kind === "pi.assistant" &&
      entry.model?.[0]?.role === "assistant" &&
      textOf(entry.model).trim() !== "";
    const line = OWN.has(kind) && record(entry.data)?.line !== undefined;
    if (words || line || MESSAGES.has(kind)) this.#drawn.push(id);
    else if (BETWEEN.has(kind)) this.#between.add(id);
    if (entry.model && entry.model.length > 0) {
      this.#withModel.push({ id: entry.id, head: entry.head !== undefined });
      const last = entry.model.at(-1);
      this.#atRest = last?.role === "assistant" && last.stopReason === "stop";
    }
    if (entry.head !== undefined) {
      this.#heads.push({ id: entry.id, head: entry.head });
    }
    for (const edit of entry.edits ?? []) {
      if (edit.action === "omit") this.#omitted.add(edit.target);
      else this.#omitted.delete(edit.target);
      this.#edited.set(edit.target, formOf(edit));
    }
  }

  /**
   * The Durable entry to show in the chat for a pi entry, on any branch: its
   * own, or the nearest one drawn, with the side it is on. Steps and a
   * compaction stand right above the message after them; what draws nothing
   * belongs to the one before it.
   */
  drawnAt(piId: string): Drawn | undefined {
    let native = this.#nativeOf.get(piId);
    const own = native !== undefined;
    for (let id: string | null = piId; native === undefined && id !== null; ) {
      id = this.sm.getEntry(id)?.parentId ?? null;
      if (id !== null) native = this.#nativeOf.get(id);
    }
    if (native === undefined) {
      const [first] = this.#drawn;
      return first === undefined ? undefined : { entry: first, side: "after" };
    }
    let from = 0;
    let to = this.#drawn.length;
    while (from < to) {
      const middle = (from + to) >> 1;
      if ((this.#drawn[middle] as number) < native) from = middle + 1;
      else to = middle;
    }
    const after = this.#drawn[from];
    const before = this.#drawn[from - 1];
    if (after === native && own) return { entry: native };
    const next = after !== undefined && {
      entry: after,
      side: "after" as const,
    };
    const last = before !== undefined && {
      entry: before,
      side: "before" as const,
    };
    return (
      (after === native || this.#between.has(native)
        ? next || last
        : last || next) || undefined
    );
  }

  #bind(piId: string, native: number): void {
    this.#nativeOf.set(piId, native);
    const parts = this.#partsOf.get(native);
    if (parts) parts.push(piId);
    else this.#partsOf.set(native, [piId]);
  }

  #inject(entry: Record<string, unknown> & { type: string; id: string }): void {
    const full = {
      parentId: this.sm.getLeafId(),
      timestamp: EPOCH,
      ...entry,
    } as unknown as PiEntry;
    (this.sm as unknown as RawManager)._appendEntry(full);
  }

  /**
   * Through pi, which indexes labels there. Nothing addresses a label's own id.
   * pi gives it the time of the replay, so the stored one is kept beside it.
   */
  #label(targetId: string, label: string | undefined, at?: unknown): void {
    if (!this.sm.getEntry(targetId)) return;
    this.sm.appendLabelChange(targetId, label);
    this.#name(targetId, at);
  }

  #name(targetId: string, at: unknown): void {
    const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
    if (Number.isNaN(time)) this.#named.delete(targetId);
    else this.#named.set(targetId, time);
  }

  /** When the entry got its name; undefined when that is not stored. */
  namedAt(piId: string): number | undefined {
    return this.#named.get(piId);
  }

  #timestamp(messages: readonly Message[] | undefined): string {
    const at = messages?.[0]?.timestamp;
    return typeof at === "number" ? new Date(at).toISOString() : EPOCH;
  }

  /** Another writer's entry. True when it starts a new context. */
  #replayForeign(entry: NativeEntry): boolean {
    let compacted = false;
    if (entry.kind === ASIDE_KIND) {
      const { author, said, sentAt } = record(entry.data) ?? {};
      this.#asides.push({
        after: this.sm.getLeafId(),
        author,
        said: String(said),
        sentAt: Number(sentAt),
      });
      return false;
    }
    if (entry.head !== undefined) {
      const id = "d" + entry.id;
      const kept = this.sm
        .getBranch()
        .find((e) => (this.#nativeOf.get(e.id) ?? -1) >= (entry.head ?? 0));
      this.#foreign.set(id, entry.model ?? []);
      this.#inject({
        type: "compaction",
        id,
        timestamp: this.#timestamp(entry.model),
        summary: textOf(entry.model),
        // Its own id keeps nothing before it.
        firstKeptEntryId: entry.head === entry.id ? id : (kept?.id ?? id),
        tokensBefore: 0,
      });
      this.#bind(id, entry.id);
      compacted = true;
    } else {
      const messages = (entry.model ?? []).filter(
        (message) =>
          !(
            message.role === "toolResult" &&
            message.toolCallId.startsWith(TURN_CALL_PREFIX)
          ),
      );
      messages.forEach((message, i) => {
        const id =
          messages.length === 1 ? "d" + entry.id : "d" + entry.id + "." + i;
        this.#inject({
          type: "message",
          id,
          timestamp: this.#timestamp([message]),
          message: realMessage(message),
        });
        this.#bind(id, entry.id);
        if (message.role === "user") {
          const { kind, data } = entry;
          const placedAt = message.timestamp;
          const began = this.#began;
          if (placedAt === began.at && entry.byTaskId === undefined) {
            // Two at once: the one before had waited, for this one or with it.
            this.#began = { ...began, at: began.before };
            const waited = this.#inputs.get(began.id);
            if (waited) {
              const sentAfter = began.before;
              this.#inputs.set(began.id, { ...waited, sentAfter });
            }
          } else if (entry.byTaskId === undefined && this.#atRest) {
            this.#began = { id, at: placedAt, before: began.at };
          }
          const sentAfter = this.#began.at;
          this.#inputs.set(id, { kind, data, placedAt, sentAfter });
        }
      });
    }
    this.#replayEdits(entry);
    // Anchors of the plugin this one replaced.
    if (entry.kind === "pc.anchor") {
      const data = record(entry.data);
      const target = this.#partsOf.get(Number(data?.entry))?.at(-1);
      if (target && typeof data?.name === "string") {
        this.#label(target, "anchor:" + data.name);
      }
    }
    return compacted;
  }

  #replayEdits(entry: NativeEntry): void {
    let n = 0;
    for (const edit of entry.edits ?? []) {
      const parts = this.#partsOf.get(edit.target) ?? [];
      // The app's new system prompt leaves out the older ones, but only from
      // where it stands.
      if (!entry.model?.some(({ role }) => role === "system")) {
        this.#given.set(edit.target, { edit, by: entry.id });
      }
      parts.forEach((targetId, i) => {
        const mine = partOf(edit, i, parts);
        this.#inject({
          type: "context_edit",
          id: "d" + entry.id + ".e" + n++,
          targetId,
          replacement: mine.length === 0 ? null : { content: joined(mine) },
        });
      });
    }
  }

  #replayOwn(entry: NativeEntry): void {
    const pi = record(record(entry.data)?.pi);
    const id = typeof pi?.id === "string" ? pi.id : "d" + entry.id;
    switch (entry.kind) {
      case KINDS.label:
        if (typeof pi?.targetId === "string") {
          this.#label(
            pi.targetId,
            typeof pi.label === "string" ? pi.label : undefined,
            pi.timestamp,
          );
        }
        return;
      case KINDS.start:
        this.#foreign.set("d" + entry.id, entry.model ?? []);
        return;
      case KINDS.move:
        if (pi) this.#applyMove(pi, entry.id);
        return;
      case KINDS.message:
        this.#touched = true;
        this.#inject({
          ...pi,
          type: "custom_message",
          id,
          parentId: this.sm.getLeafId(),
          timestamp: pi?.timestamp ?? this.#timestamp(entry.model),
          content: contentOf(entry.model?.[0]),
        });
        this.#bind(id, entry.id);
        return;
      case KINDS.again:
        this.#touched = true;
        this.#inject({
          type: "message",
          id,
          timestamp: this.#timestamp(entry.model),
          message: entry.model?.[0],
        });
        this.#bind(id, entry.id);
        return;
      default: {
        if (!pi) return;
        if (entry.kind !== KINDS.note) this.#touched = true;
        this.#inject({
          ...pi,
          type: String(pi.type),
          id,
          // Only a rewind moves back to an earlier entry.
          parentId:
            entry.kind === KINDS.rewind ? pi.parentId : this.sm.getLeafId(),
        });
        if (entry.kind === KINDS.rewind) this.#bind(id, entry.id);
        if (entry.kind === KINDS.edit) this.#editBy.set(id, entry.id);
      }
    }
  }

  /**
   * Write what the core added since the last save, in one commit and in order.
   * After a failed commit the entries wait for the next save.
   */
  async save(commit: MirrorCommit): Promise<void> {
    if (this.#out.length === 0) return;
    const batch = this.#out;
    this.#out = [];
    const placed: { entry: PiEntry; id: number; draft: NativeDraft }[] = [];
    try {
      await commit(async (append) => {
        placed.length = 0;
        // Ids given inside this commit: a later draft may target an earlier one.
        const ids = new Map<string, number>();
        const omitted = new Set(this.#omitted);
        for (const entry of batch) {
          for (const draft of this.#drafts(entry, batch, ids, omitted)) {
            const id = await append(draft);
            ids.set(entry.id, id);
            placed.push({ entry, id, draft });
          }
        }
      });
    } catch (error) {
      this.#out = [...batch, ...this.#out];
      throw error;
    }
    for (const { entry, id, draft } of placed) {
      this.#ownWrites.add(id);
      if (draft.kind === KINDS.edit) this.#editBy.set(entry.id, id);
      if (draft.kind === KINDS.start) {
        this.#foreign.set("d" + id, draft.model ?? []);
      } else if (draft.model?.length) {
        this.#bind(entry.id, id);
      }
      this.#noteNative({
        id,
        kind: draft.kind,
        data: draft.data,
        model: draft.model,
        head: draft.head === "self" ? id : draft.head,
        edits: draft.edits,
      });
    }
  }

  /**
   * Go to another point of the tree. One entry says so and carries the edits
   * that leave out what is not on the way there and give back what is, so the
   * chat is never between two points. Everything of ours must be saved.
   */
  async move(to: Move, commit: MirrorCommit): Promise<void> {
    const { target } = to;
    const path = target === null ? [] : this.sm.getBranch(target);
    const onPath = new Set(path.map((e) => e.id));
    const natives = new Set(path.map((e) => this.#nativeOf.get(e.id)));
    const { edits, left } = this.#editsTo(path, onPath);

    const inForce = this.#heads.findLast((h) => natives.has(h.id));
    const newest = this.#heads.at(-1);
    const [start] = this.#startDraft(inForce, newest?.id ?? 0);
    // An earlier move may have set the same start.
    const starts =
      start &&
      (start.head !== newest?.head ||
        JSON.stringify(start.model) !==
          JSON.stringify(newest && this.#headModel(newest.id)))
        ? [start]
        : [];

    const timestamp = new Date().toISOString();
    const fromId = this.stableId(this.sm.getLeafId());
    const summary = to.summary && {
      ...to.summary,
      type: "branch_summary" as const,
      id: crypto.randomUUID().slice(0, 8),
      parentId: this.stableId(target),
      timestamp,
      fromId: fromId ?? "root",
    };
    const pi = json({
      type: "move",
      id: crypto.randomUUID().slice(0, 8),
      // The message after a naming has the label as its parent.
      targetId: this.stableId(target),
      fromId,
      timestamp,
      summary,
    });
    const drafts: NativeDraft[] = [
      ...starts,
      {
        kind: KINDS.move,
        // Pi Roam's page stops updating on an entry with edits and no model.
        model: summary ? this.#render(summary) : [],
        ...(edits.length > 0 ? { edits } : {}),
        data: json({ pi, line: to.line(left) }),
      },
    ];
    let ids: number[] = [];
    await commit(async (append) => {
      ids = [];
      for (const draft of drafts) ids.push(await append(draft));
    });
    drafts.forEach((draft, i) => {
      const id = ids[i] as number;
      this.#ownWrites.add(id);
      if (draft.kind === KINDS.start) {
        this.#foreign.set("d" + id, draft.model ?? []);
      } else {
        this.#replaying = true;
        try {
          this.#applyMove(pi, id);
        } finally {
          this.#replaying = false;
        }
      }
      this.#noteNative({
        id,
        kind: draft.kind,
        data: draft.data,
        model: draft.model,
        head: draft.head === "self" ? id : draft.head,
        edits: draft.edits,
      });
    });
  }

  /** A stored id: a label gets a new one at each replay, so its parent's. */
  stableId(piId: string | null): string | null {
    let id = piId;
    for (;;) {
      const entry = id === null ? undefined : this.sm.getEntry(id);
      if (entry?.type !== "label") return id;
      id = entry.parentId;
    }
  }

  #applyMove(pi: Record<string, unknown>, native: number): void {
    const target = pi.targetId;
    if (target === null) this.sm.resetLeaf();
    else if (typeof target === "string" && this.sm.getEntry(target)) {
      this.sm.branch(target);
    }
    this.#touched = true;
    const summary = record(pi.summary);
    if (typeof summary?.id !== "string") return;
    this.#inject({
      ...summary,
      type: "branch_summary",
      id: summary.id,
      parentId: this.sm.getLeafId(),
    });
    this.#bind(summary.id, native);
  }

  /** The edits that make the model read `path`, and how many entries it loses. */
  #editsTo(
    path: readonly PiEntry[] | readonly SessionEntry[],
    onPath: ReadonlySet<string>,
  ): { edits: NativeEdit[]; left: number } {
    const latest = new Map<string, ContextEdit>();
    for (const e of path as readonly SessionEntry[]) {
      if (e.type === "context_edit") latest.set(e.targetId, e);
    }
    const edits: NativeEdit[] = [];
    let left = 0;
    let before = false;
    for (const { id, head } of this.#withModel) {
      if (head) continue;
      const parts = this.#partsOf.get(id);
      const kept = parts?.filter((piId) => onPath.has(piId)) ?? [];
      // The result of a hidden call is in no pi entry: it goes with its call.
      const on: boolean = parts ? kept.length > 0 : before;
      before = on;
      const now = this.#edited.get(id);
      if (!on) {
        if (now === OMITTED) continue;
        edits.push({ target: id, action: "omit" });
        left++;
      } else if (parts && (now !== undefined || kept.length < parts.length)) {
        const edit = this.#edit(id, kept, latest);
        if (formOf(edit) !== now) edits.push(edit);
      }
    }
    return { edits, left };
  }

  #drafts(
    entry: PiEntry,
    batch: readonly PiEntry[],
    ids: ReadonlyMap<string, number>,
    omitted: Set<number>,
  ): NativeDraft[] {
    const nativeOf = (piId: string) =>
      ids.get(piId) ?? this.#nativeOf.get(piId);
    switch (entry.type) {
      case "label":
        return [{ kind: KINDS.label, data: json({ pi: entry }) }];
      case "custom_message": {
        return [
          {
            kind: KINDS.message,
            model: this.#render(entry),
            data: dataOf(entry, "content"),
          },
        ];
      }
      case "message": {
        return [
          {
            kind: KINDS.again,
            model: this.#render(entry),
            data: dataOf(entry, "message"),
          },
        ];
      }
      case "context_edit": {
        const target = nativeOf(entry.targetId);
        const edits =
          target === undefined
            ? undefined
            : [this.#editOf(target, entry, batch, omitted)];
        // Pi Roam copies an entry with edits as {...entry, model}, and its page
        // stops updating on a missing one.
        return [
          { kind: KINDS.edit, model: [], edits, data: json({ pi: entry }) },
        ];
      }
      case "branch_summary":
        return this.#rewindDrafts(entry, batch, ids, omitted);
      default:
        return [{ kind: KINDS.note, data: dataOf(entry) }];
    }
  }

  /** What the model reads of one entry. */
  #render(entry: SessionEntry): Message[] {
    return json(
      this.#kit.convertToLlm(
        this.#kit.sessionEntryToContextMessages(entry) as never[],
      ),
    );
  }

  /** The state of a Durable entry after the edits up to and including `upTo`. */
  #editOf(
    target: number,
    upTo: PiEntry,
    batch: readonly PiEntry[],
    omitted: Set<number>,
  ): NativeEdit {
    const latest = new Map<string, ContextEdit>();
    const until = batch.indexOf(upTo);
    const later = new Set(batch.slice(until + 1).map((e) => e.id));
    for (const e of this.sm.getBranch(upTo.id)) {
      if (e.type === "context_edit" && !later.has(e.id)) {
        latest.set(e.targetId, e);
      }
    }
    const parts = this.#partsOf.get(target) ?? [
      (upTo as { targetId?: string }).targetId ?? "",
    ];
    const edit = this.#edit(target, parts, latest);
    if (edit.action === "omit") omitted.add(target);
    else omitted.delete(target);
    return edit;
  }

  /**
   * The edit that leaves `parts` of a Durable entry: of each part our own edit,
   * or what another writer's newest one made of it when that came later.
   */
  #edit(
    target: number,
    parts: readonly string[],
    latest: ReadonlyMap<string, ContextEdit>,
  ): NativeEdit {
    const given = this.#given.get(target);
    const all = this.#partsOf.get(target) ?? parts;
    const ours = (piId: string) => {
      const edit = latest.get(piId);
      if (!edit || !given) return edit;
      if (/^d\d+\.e\d+$/.test(edit.id)) return undefined;
      return (this.#editBy.get(edit.id) ?? Infinity) > given.by
        ? edit
        : undefined;
    };
    const messages = parts.flatMap((piId) => {
      const own = ours(piId);
      if (given && !own) return partOf(given.edit, all.indexOf(piId), all);
      const replacement = own?.replacement;
      if (replacement === null) return [];
      const source = this.sm.getEntry(piId);
      if (!source) return [];
      return this.#render(source).map((message) =>
        replacement === undefined
          ? message
          : ({
              ...message,
              content:
                message.role !== "user" &&
                typeof replacement.content === "string"
                  ? [{ type: "text", text: replacement.content }]
                  : replacement.content,
            } as Message),
      );
    });
    if (messages.length === 0) return { target, action: "omit" };
    return { target, action: "replace", messages: json(messages) };
  }

  /**
   * A rewind: the summary, and every entry after the branch point left out. A
   * head marker written after the branch point would keep the entries before it
   * out of the context, so the head goes back first.
   */
  #rewindDrafts(
    entry: PiEntry,
    batch: readonly PiEntry[],
    ids: ReadonlyMap<string, number>,
    omitted: Set<number>,
  ): NativeDraft[] {
    const drafts: NativeDraft[] = [];
    const path = new Set<number>();
    let branchPoint = 0;
    let anchor: string | undefined;
    // Without a parent the summary starts the chat; pi reads no id as the leaf.
    const kept = entry.parentId ? this.sm.getBranch(entry.parentId) : [];
    for (const e of kept) {
      const label = this.sm.getLabel(e.id);
      if (label?.startsWith(LABEL_PREFIX)) {
        anchor = label.slice(LABEL_PREFIX.length);
      }
      const id = ids.get(e.id) ?? this.#nativeOf.get(e.id);
      if (id === undefined) continue;
      path.add(id);
      branchPoint = Math.max(branchPoint, id);
    }
    // The start in force when the branch point was written: every move back
    // writes a new one, so the last one before it is that one.
    drafts.push(
      ...this.#startDraft(
        this.#heads.findLast((h) => h.id <= branchPoint),
        branchPoint,
      ),
    );
    const edits: NativeEdit[] = [];
    const written = [...ids.values()].map((id) => ({ id, head: false }));
    for (const { id, head } of [...this.#withModel, ...written]) {
      if (id <= branchPoint || path.has(id) || head || omitted.has(id)) {
        continue;
      }
      omitted.add(id);
      edits.push({ target: id, action: "omit" });
    }
    drafts.push({
      kind: KINDS.rewind,
      model: this.#render(entry),
      ...(edits.length > 0 ? { edits } : {}),
      data: json({
        pi: entry,
        line: rewindLine(
          anchor,
          edits.length,
          (entry as { summary?: string }).summary ?? "",
          batch.find(
            (e) =>
              e.type === "custom_message" &&
              record(e.details)?.summaryId === entry.id,
          ),
        ),
      }),
    });
    return drafts;
  }

  /**
   * The context's start as the head `inForce` set it, or the chat's own start
   * without one. Nothing to write when no later head has moved it.
   */
  #startDraft(
    inForce: { id: number; head: number } | undefined,
    fallback: number,
  ): NativeDraft[] {
    if (!this.#heads.some((h) => h.id > (inForce?.id ?? 0))) return [];
    return [
      {
        kind: KINDS.start,
        head: inForce?.head ?? this.#withModel[0]?.id ?? fallback,
        ...(inForce ? { model: this.#headModel(inForce.id) } : {}),
      },
    ];
  }

  #headModel(native: number): readonly Message[] | undefined {
    const given = this.#given.get(native)?.edit;
    const model = given ? given.messages : this.#foreign.get("d" + native);
    return model && model.length > 0 ? model : undefined;
  }
}

function textOf(messages: readonly Message[] | undefined): string {
  return (messages ?? [])
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("\n"),
    )
    .join("\n");
}
