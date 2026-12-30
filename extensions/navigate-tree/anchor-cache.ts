/**
 * anchor-cache — a cache marker at the anchor in the summary request (#159).
 *
 * Anthropic reads a cache entry only where an earlier request put a
 * `cache_control` marker, looking back about 20 content blocks from each
 * marker of the new request. pi's markers sit on the last tool, the system
 * blocks and the newest message, so an entry exists only where an earlier
 * request ended. The turn after a rewind ends a few blocks past the anchor:
 * when the anchor is many turns back, no entry is in reach and the whole
 * kept context is written again (#158 reports it).
 *
 * The summary request is the one request that knows the rewind target and
 * still sends the whole context. A marker on the last block of the anchor's
 * kept turn (the rewind's branch point, #97) in that request writes an entry
 * that ends exactly where the kept context ends; the turn after the rewind
 * reads it. Measured on an Opus replay: 2.5k read / 25.1k written without the
 * marker, 25.6k read / 2.0k written with it, the summary request unchanged.
 *
 * Anthropic accepts at most 4 markers. pi puts one on each system block, and
 * with a Claude subscription the first block is the ~15-token Claude Code
 * identity line, so that marker moves to the anchor. With 3 markers the
 * anchor takes the fourth. Pure: no pi runtime imports.
 */

/** Anthropic's limit on `cache_control` markers per request. */
export const ANTHROPIC_MAX_CACHE_MARKERS = 4;

/** How the branch point is found in the payload. */
export type AnchorBlockKey =
  | { kind: "toolResult"; toolUseId: string }
  | { kind: "toolUse"; toolUseId: string }
  | {
      kind: "text";
      text: string;
      match: "exact" | "contains";
      /** Matches behind the branch point, passed over in the search. */
      later?: number;
    };

/** The entry shapes {@link anchorBlockKey} reads (a pi `SessionEntry`). */
export interface AnchorEntryLike {
  type: string;
  id?: string;
  message?: {
    role?: string;
    content?: unknown;
    toolCallId?: unknown;
    stopReason?: unknown;
  };
  content?: unknown;
  summary?: unknown;
}

/** pi-ai `anthropic-messages`' `normalizeToolCallId`. */
export function normalizeAnthropicToolCallId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

function lastText(content: unknown): string | undefined {
  if (typeof content === "string")
    return content.trim() === "" ? undefined : content;
  if (!Array.isArray(content)) return undefined;
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i] as { type?: unknown; text?: unknown } | null;
    if (
      block?.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim() !== ""
    ) {
      return block.text;
    }
  }
  return undefined;
}

function lastToolCallId(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const call = content.findLast(
    (block) => (block as { type?: unknown } | null)?.type === "toolCall",
  ) as { id?: unknown } | undefined;
  return typeof call?.id === "string" && call.id.length > 0
    ? normalizeAnthropicToolCallId(call.id)
    : undefined;
}

/**
 * The payload key of one entry, or `undefined` when it has no block a marker
 * can go on: the model isn't sent it, or it holds only thinking.
 */
export function anchorBlockKey(
  entry: AnchorEntryLike,
): AnchorBlockKey | undefined {
  if (entry.type === "message") {
    const message = entry.message;
    if (message?.role === "toolResult") {
      return typeof message.toolCallId === "string" &&
        message.toolCallId.length > 0
        ? {
            kind: "toolResult",
            toolUseId: normalizeAnthropicToolCallId(message.toolCallId),
          }
        : undefined;
    }
    if (message?.role === "user" || message?.role === "assistant") {
      // pi-ai leaves a failed reply out of the request.
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        return undefined;
      }
      // The calls stand behind the text. pi-ai answers an open one itself, so
      // the block is the same in both requests.
      const toolUseId =
        message.role === "assistant"
          ? lastToolCallId(message.content)
          : undefined;
      if (toolUseId !== undefined) return { kind: "toolUse", toolUseId };
      const text = lastText(message.content);
      return text === undefined
        ? undefined
        : { kind: "text", text, match: "exact" };
    }
    return undefined;
  }
  if (entry.type === "custom_message") {
    const text = lastText(entry.content);
    return text === undefined
      ? undefined
      : { kind: "text", text, match: "exact" };
  }
  // pi wraps summaries (<summary>…</summary>) when it sends them.
  if (entry.type === "branch_summary" || entry.type === "compaction") {
    return typeof entry.summary === "string" && entry.summary.length > 0
      ? { kind: "text", text: entry.summary, match: "contains" }
      : undefined;
  }
  return undefined;
}

/** An entry of pi's session projection: what the model is sent of it. */
export interface ProjectedEntryLike {
  readonly sourceEntry: AnchorEntryLike;
  readonly messages: readonly unknown[];
}

function textsOf(message: unknown): string[] {
  const { role, content, summary, stopReason } = message as {
    role?: unknown;
    content?: unknown;
    summary?: unknown;
    stopReason?: unknown;
  };
  if (stopReason === "error" || stopReason === "aborted") return [];
  // A result's text is inside its tool_result block.
  if (role === "toolResult" || role === "system") return [];
  if (typeof summary === "string") return [summary];
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    block?.type === "text" && typeof block.text === "string"
      ? [block.text]
      : [],
  );
}

/**
 * The payload key of the last block the model is sent up to `branchPoint`
 * (#175). The branch point itself can be an entry the model never sees: the
 * `start` anchor sits on whatever came last before the first reply, and that
 * is often an extension's own entry or, in Pi Roam, the system prompt.
 * `entries` end where the request does.
 */
export function anchorKeyAt(
  entries: readonly ProjectedEntryLike[],
  branchPoint: string,
): AnchorBlockKey | undefined {
  const at = entries.findIndex((e) => e.sourceEntry.id === branchPoint);
  for (let i = at; i >= 0; i--) {
    const { sourceEntry, messages } = entries[i];
    const key = messages.length > 0 ? anchorBlockKey(sourceEntry) : undefined;
    if (!key) continue;
    if (key.kind !== "text") return key;
    const later = entries
      .slice(i + 1)
      .flatMap((e) => e.messages.flatMap(textsOf))
      .filter((text) =>
        key.match === "exact" ? text === key.text : text.includes(key.text),
      ).length;
    return later > 0 ? { ...key, later } : key;
  }
  return undefined;
}

type Block = Record<string, unknown>;
type Message = { role?: unknown; content?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function blockMatches(block: Block, key: AnchorBlockKey): boolean {
  if (key.kind === "toolResult") {
    return block.type === "tool_result" && block.tool_use_id === key.toolUseId;
  }
  if (key.kind === "toolUse") {
    return block.type === "tool_use" && block.id === key.toolUseId;
  }
  if (block.type !== "text" || typeof block.text !== "string") return false;
  return key.match === "exact"
    ? block.text === key.text
    : block.text.includes(key.text);
}

/** Why no marker was placed, or where it went. */
export type AnchorMarkResult =
  | {
      placed: true;
      messageIndex: number;
      freed: "identity" | "none";
      payload: Record<string, unknown>;
    }
  | {
      placed: false;
      reason:
        | "not-anthropic"
        | "caching-off"
        | "no-match"
        | "already-marked"
        | "no-free-slot";
    };

/**
 * Put a cache marker on the branch point's block in an Anthropic Messages
 * payload. Returns a modified copy; the input is never mutated. The last
 * message (the summary instruction) is never searched: the branch point
 * always precedes it.
 */
export function markAnchorInPayload(
  payload: unknown,
  key: AnchorBlockKey,
): AnchorMarkResult {
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.messages) ||
    typeof payload.model !== "string"
  ) {
    return { placed: false, reason: "not-anthropic" };
  }
  if (
    payload.system !== undefined &&
    typeof payload.system !== "string" &&
    !Array.isArray(payload.system)
  ) {
    return { placed: false, reason: "not-anthropic" };
  }
  const messages = payload.messages as Message[];
  const markers: Array<Record<string, unknown>> = [];
  const collect = (block: unknown) => {
    if (isRecord(block) && isRecord(block.cache_control))
      markers.push(block.cache_control);
  };
  if (Array.isArray(payload.tools)) payload.tools.forEach(collect);
  if (Array.isArray(payload.system)) payload.system.forEach(collect);
  for (const message of messages) {
    if (!isRecord(message)) return { placed: false, reason: "not-anthropic" };
    if (Array.isArray(message.content)) message.content.forEach(collect);
  }
  // No marker at all: caching is off for this request (retention "none").
  if (markers.length === 0) return { placed: false, reason: "caching-off" };

  let at: { message: number; block: number } | undefined;
  let later = key.kind === "text" ? (key.later ?? 0) : 0;
  for (let m = messages.length - 2; m >= 0 && !at; m--) {
    const content = messages[m].content;
    if (typeof content === "string") {
      if (
        key.kind === "text" &&
        blockMatches({ type: "text", text: content }, key) &&
        later-- <= 0
      ) {
        at = { message: m, block: -1 };
      }
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (let b = content.length - 1; b >= 0; b--) {
      if (
        isRecord(content[b]) &&
        blockMatches(content[b] as Block, key) &&
        later-- <= 0
      ) {
        at = { message: m, block: b };
        break;
      }
    }
  }
  if (!at) return { placed: false, reason: "no-match" };
  const found = messages[at.message].content;
  if (
    Array.isArray(found) &&
    isRecord(found[at.block]) &&
    isRecord((found[at.block] as Block).cache_control)
  ) {
    return { placed: false, reason: "already-marked" };
  }

  let freed: "identity" | "none" = "none";
  const system = Array.isArray(payload.system)
    ? (payload.system as unknown[])
    : undefined;
  if (markers.length >= ANTHROPIC_MAX_CACHE_MARKERS) {
    // The identity line's marker caches ~15 tokens past the tool marker; the
    // prompt block right after it keeps its own.
    if (
      markers.length === ANTHROPIC_MAX_CACHE_MARKERS &&
      system !== undefined &&
      system.length >= 2 &&
      isRecord(system[0]) &&
      isRecord(system[0].cache_control) &&
      isRecord(system[1]) &&
      isRecord(system[1].cache_control)
    ) {
      freed = "identity";
    } else {
      return { placed: false, reason: "no-free-slot" };
    }
  }

  const marker = structuredClone(markers[markers.length - 1]);
  const copy = structuredClone(payload) as Record<string, unknown>;
  if (freed === "identity") {
    delete ((copy.system as unknown[])[0] as Block).cache_control;
  }
  const target = (copy.messages as Message[])[at.message];
  if (at.block === -1) {
    // pi sends the newest message the same way: one text block equals the string.
    target.content = [
      { type: "text", text: target.content as string, cache_control: marker },
    ];
  } else {
    ((target.content as unknown[])[at.block] as Block).cache_control = marker;
  }
  return { placed: true, messageIndex: at.message, freed, payload: copy };
}
