/**
 * request-view — navigate-tree's edits to the request pi is about to send
 * (#122).
 *
 * pi builds every request from the session, so a rewind, a hidden attempt and
 * a replaced tool result are already in it. Only four things are not in the
 * session, and only those are edited here. Everything else in the list stays
 * as it is: other extensions' edits, and the system messages in their places.
 * A rebuilt list would drop the first and make pi fold the second into the
 * leading prompt, which misses the whole prompt cache.
 *
 * The handler gets copies, not the session's own objects, so a message is
 * found by its key. A key that matches nothing is skipped, but for a pending
 * rewind's instruction: the next reply is taken as the summary, so the request
 * always asks for one.
 *
 * Pure: no pi runtime imports.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** An entry of pi's session projection, with the messages it sends. */
export interface ProjectedEntry {
  readonly sourceEntry: SessionEntry;
  readonly messages: readonly AgentMessage[];
}

/** What navigate-tree wants from the next request, by session entry id. */
export interface RequestEdits {
  /** The pending rewind's instruction: the request ends there (#90, O2). */
  readonly instructionEntryId?: string;
  /** Tool results of failed and aborted rewinds (#90, O5). */
  readonly failedResultIds?: readonly string[];
  /**
   * The size of a forced rewind's context (#107): the PREFIX up to the
   * planner's entry, never a total. pi's `estimateContextTokens` adds every
   * message after that reply by itself.
   */
  readonly usage?: { readonly tokens: number; readonly entryId?: string };
}

/** {@link RequestEdits} by message key. */
export interface RequestPlan {
  readonly instruction:
    | { readonly key: string; readonly message: AgentMessage }
    | undefined;
  /** What came after the instruction, but for system messages. */
  readonly late: ReadonlySet<string>;
  readonly failed: ReadonlySet<string>;
  readonly stale: ReadonlySet<string>;
  readonly usage:
    | { readonly tokens: number; readonly key: string | undefined }
    | undefined;
}

/**
 * Role, time, and the tool call or custom type; the count tells messages of
 * one moment apart.
 */
function messageKeys(messages: readonly AgentMessage[]): string[] {
  const seen = new Map<string, number>();
  return messages.map((message) => {
    const kind =
      message.role === "toolResult"
        ? message.toolCallId
        : message.role === "custom"
          ? message.customType
          : message.role === "assistant"
            ? message.responseId
            : "";
    const key = `${message.role} ${message.timestamp} ${kind}`;
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    return `${key} ${count}`;
  });
}

/** Find the messages of `edits` in the session projection `entries`. */
export function planRequest(
  entries: readonly ProjectedEntry[],
  edits: RequestEdits,
): RequestPlan {
  const keys = messageKeys(entries.flatMap((e) => e.messages));
  let next = 0;
  const keysAt = entries.map(({ messages }) => {
    const start = next;
    next += messages.length;
    return keys.slice(start, next);
  });
  const indexOf = (id: string | undefined) =>
    entries.findIndex((e) => e.sourceEntry.id === id);
  const instruction = indexOf(edits.instructionEntryId);
  // An edit committed after the instruction is not part of what the frozen
  // request says: the replies before it keep their usage.
  const sent = instruction < 0 ? entries : entries.slice(0, instruction + 1);
  const { usage } = edits;
  const key = keysAt[instruction]?.at(-1);
  const message = entries[instruction]?.messages.at(-1);
  return {
    instruction: key !== undefined && message ? { key, message } : undefined,
    late: new Set(
      entries
        .slice(sent.length)
        .flatMap(({ messages }, i) =>
          keysAt[sent.length + i].filter(
            (_, j) => messages[j].role !== "system",
          ),
        ),
    ),
    failed: new Set(
      edits.failedResultIds?.flatMap((id) => keysAt[indexOf(id)] ?? []),
    ),
    stale: new Set(
      staleUsageFlags(sent).flatMap((stale, i) => (stale ? keysAt[i] : [])),
    ),
    usage: usage && {
      tokens: usage.tokens,
      key: keysAt[indexOf(usage.entryId)]?.at(-1),
    },
  };
}

/**
 * `messages` (the whole request, system messages included) with `plan`
 * applied, or undefined when nothing changes. Never mutates its input.
 */
export function requestView(
  messages: readonly AgentMessage[],
  plan: RequestPlan,
): AgentMessage[] | undefined {
  const { instruction, late } = plan;
  const given = messageKeys(messages).map((key, i) => ({
    message: messages[i],
    key,
  }));
  // While a rewind waits for its summary the conversation ends at its
  // instruction, so every attempt sends the same messages. A system message
  // behind it stays: it says which tools and prompt are in force. Without the
  // instruction there is no such place, and what came later goes by key.
  const end = given.findIndex(({ key }) => key === instruction?.key);
  const kept = given.filter(({ message, key }, i) =>
    end < 0 ? !late.has(key) : i <= end || message.role === "system",
  );
  if (instruction && end < 0) {
    kept.push({
      ...instruction,
      message: structuredClone(instruction.message),
    });
  }
  const sized = plan.usage ? sizedReply(kept, plan.usage.key) : -1;
  const view = kept.map(({ message, key }, i) => {
    if (plan.usage && i === sized) {
      return withContextTokens(message, plan.usage.tokens);
    }
    if (plan.stale.has(key)) return withContextTokens(message, 0);
    // The text is a persisted `context_edit`; `isError` is not editable there.
    if (plan.failed.has(key) && message.role === "toolResult") {
      return { ...message, isError: true };
    }
    return message;
  });
  // pi-ai sends a prompt as the prompt only when it is the first message. An
  // extension that writes at session start gets in front of it.
  const prompt = view.findIndex((message) => message.role === "system");
  if (prompt > 0) view.unshift(...view.splice(prompt, 1));
  return view.length === messages.length &&
    view.every((message, i) => message === messages[i])
    ? undefined
    : view;
}

/**
 * Per entry, whether its assistant usage is stale (#101). An assistant's usage
 * measures the whole context it was sent with. One produced after a
 * `context_edit`'s target but before that edit was sent with the edited-away
 * content counted, so pi's output clamp would size max_tokens from too large a
 * count. An entry at `i` is stale iff some `context_edit` at `e` targets an
 * entry at `t` with `t < i < e`. Indices are branch order over the projection,
 * which keeps the `context_edit` entries themselves (with no messages).
 * Targets outside it are ignored.
 */
function staleUsageFlags(entries: readonly ProjectedEntry[]): boolean[] {
  const position = new Map<string, number>();
  for (const [i, { sourceEntry }] of entries.entries()) {
    if (!position.has(sourceEntry.id)) position.set(sourceEntry.id, i);
  }
  const stale = entries.map(() => false);
  for (const [edit, { sourceEntry }] of entries.entries()) {
    if (sourceEntry.type !== "context_edit") continue;
    const target = position.get(sourceEntry.targetId);
    if (target === undefined) continue;
    for (let i = target + 1; i < edit; i++) stale[i] = true;
  }
  return stale;
}

/**
 * Index of the reply the calibrated size goes on (#107), or -1. The planner's
 * reply is the target: its usage is the plan's baseline. "Newest stale" would
 * drift onto a later reply that an unrelated `context_edit` made stale. The
 * frozen request can end before the planner's reply; then it is the newest one
 * pi's clamp reads. pi ignores the usage of an aborted or failed reply, so a
 * size written there would be lost.
 */
function sizedReply(
  kept: ReadonlyArray<{ message: AgentMessage; key: string }>,
  key: string | undefined,
): number {
  const counts = ({ message }: { message: AgentMessage }) =>
    message.role === "assistant" &&
    message.usage !== undefined &&
    message.stopReason !== "aborted" &&
    message.stopReason !== "error";
  const planned = kept.findIndex((k) => k.key === key && counts(k));
  return planned >= 0 ? planned : kept.findLastIndex(counts);
}

/**
 * `message` with `tokens` as its whole usage when it is an assistant with one.
 * Zero, not deleted, for a stale one: pi-ai reads `usage.totalTokens` unguarded
 * and skips zero totals. The four parts go too, because
 * `calculateContextTokens` falls back to them when the total is 0.
 */
function withContextTokens(
  message: AgentMessage,
  tokens: number,
): AgentMessage {
  if (message.role !== "assistant" || !message.usage) return message;
  return {
    ...message,
    usage: {
      ...message.usage,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: Math.max(0, Math.round(tokens)),
    },
  };
}
