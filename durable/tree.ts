/**
 * A chat's tree, as pi's terminal shows it with /tree: the same rows, in the
 * same order and with the same words (pi's tree-selector.js). An app draws
 * them; nothing here knows a screen.
 */
import type {
  SessionEntry,
  SessionManager,
  SessionTreeNode,
} from "@earendil-works/pi-coding-agent";
import type { Line } from "./lines.ts";

/** pi's treeFilterMode setting. */
export const TREE_FILTERS = [
  "default",
  "no-tools",
  "user-only",
  "labeled-only",
  "all",
] as const;
export type TreeFilter = (typeof TREE_FILTERS)[number];

export type RowKind = "user" | "assistant" | "summary" | "error" | "other";

/** Where the chat shows an entry; with a side, by the message next to it. */
export interface Drawn {
  readonly entry: number;
  readonly side?: "before" | "after";
}

export interface TreeRow {
  readonly id: string;
  /**
   * The lines left of the row, one character a level: "│" goes on, "├" and "└"
   * lead to the row, " " is empty.
   */
  readonly lines: string;
  readonly kind: RowKind;
  readonly text: string;
  readonly label?: string;
  /** When the row got its name, in milliseconds; missing when nobody knows. */
  readonly namedAt?: number;
  /** The nearest shown row this one comes after; null for a first one. */
  readonly above: string | null;
  /** On the branch the agent sees. */
  readonly on: boolean;
  /** Where the chat shows it; missing when the chat draws nothing yet. */
  readonly drawn?: Drawn;
}

export interface TreeView {
  readonly rows: readonly TreeRow[];
  /** The row the chat stands at: the nearest shown one. */
  readonly here: string | null;
}

/** What a person typed, where the app stores more around it; else undefined. */
export type Said = (entry: SessionEntry) => string | undefined;

const TEXT_MAX = 200;
const LINE_MAX = 60;

type Block = { type?: unknown; text?: unknown };

/** The text of a message's content. */
export function plainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((part) =>
      part?.type === "text" && typeof part.text === "string" ? part.text : "",
    )
    .join("");
}

const oneLine = (text: string) => text.replace(/[\n\t]/g, " ").trim();

function contentText(entry: SessionEntry, said: Said): string {
  if (entry.type === "custom_message") return plainText(entry.content);
  if (entry.type !== "message") return "";
  return (
    said(entry) ?? plainText((entry.message as { content?: unknown }).content)
  );
}

/** pi's bookkeeping, hidden but for "all" and "labeled-only". */
function isBookkeeping(entry: SessionEntry): boolean {
  switch (entry.type) {
    case "label":
    case "context_edit":
    case "custom":
    case "model_change":
    case "thinking_level_change":
    case "session_info":
      return true;
    default:
      return false;
  }
}

type Calls = Map<string, { name: string; args: Record<string, unknown> }>;

function shortCall(name: string, args: Record<string, unknown>): string {
  const path = String(args.path ?? args.file_path ?? "");
  switch (name) {
    case "read":
    case "write":
    case "edit":
      return `[${name}: ${path}]`;
    case "bash": {
      const command = String(args.command ?? "");
      return `[bash: ${oneLine(command).slice(0, 50)}${command.length > 50 ? "..." : ""}]`;
    }
    default: {
      const text = JSON.stringify(args) ?? "";
      return `[${name}: ${text.slice(0, 40)}${text.length > 40 ? "..." : ""}]`;
    }
  }
}

function describe(
  entry: SessionEntry,
  said: Said,
  calls: Calls,
): { kind: RowKind; text: string } {
  const other = (text: string) => ({ kind: "other" as const, text });
  switch (entry.type) {
    case "message": {
      const { message } = entry;
      const text = oneLine(contentText(entry, said).slice(0, TEXT_MAX));
      if (message.role === "user") return { kind: "user", text };
      if (message.role === "assistant") {
        if (text) return { kind: "assistant", text };
        if (message.stopReason === "aborted") {
          return { kind: "assistant", text: "(aborted)" };
        }
        return message.errorMessage
          ? { kind: "error", text: oneLine(message.errorMessage).slice(0, 80) }
          : { kind: "assistant", text: "(no content)" };
      }
      if (message.role === "toolResult") {
        const call = calls.get(message.toolCallId);
        return other(
          call
            ? shortCall(call.name, call.args)
            : `[${message.toolName ?? "tool"}]`,
        );
      }
      return other(`[${message.role}]`);
    }
    case "custom_message":
      return other(
        `[${entry.customType}]: ${oneLine(plainText(entry.content).slice(0, TEXT_MAX))}`,
      );
    case "compaction":
      // pi-durable doesn't say how many tokens a compaction took.
      return other(
        entry.tokensBefore > 0
          ? `[compaction: ${Math.round(entry.tokensBefore / 1000)}k tokens]`
          : "[compaction]",
      );
    case "branch_summary":
      return {
        kind: "summary",
        text: oneLine(entry.summary.slice(0, TEXT_MAX)),
      };
    case "custom":
      return other(`[custom: ${entry.customType}]`);
    case "context_edit":
      return other(
        `[context ${entry.replacement === null ? "omit" : "replace"}: ${entry.targetId}]`,
      );
    case "label":
      return other(`[label: ${entry.label ?? "(cleared)"}]`);
    case "model_change":
      return other(`[model: ${entry.modelId}]`);
    case "thinking_level_change":
      return other(`[thinking: ${entry.thinkingLevel}]`);
    case "session_info":
      return other(`[title: ${entry.name || "empty"}]`);
    default:
      return other(`[${entry.type}]`);
  }
}

function searchText(node: SessionTreeNode, said: Said): string {
  const { entry } = node;
  const parts = [node.label ?? ""];
  switch (entry.type) {
    case "message":
      parts.push(
        entry.message.role,
        contentText(entry, said).slice(0, TEXT_MAX),
      );
      break;
    case "custom_message":
      parts.push(entry.customType, plainText(entry.content));
      break;
    case "branch_summary":
      parts.push("branch summary", entry.summary);
      break;
    case "context_edit":
      parts.push("context edit", entry.targetId);
      break;
    case "custom":
      parts.push("custom", entry.customType);
      break;
    case "label":
      parts.push("label", entry.label ?? "");
      break;
    default:
      parts.push(entry.type);
  }
  return parts.join(" ").toLowerCase();
}

function shown(
  entry: SessionEntry,
  filter: TreeFilter,
  leaf: string | null,
  label?: string,
): boolean {
  if (entry.type === "message" && entry.message.role === "assistant") {
    const { content, stopReason } = entry.message;
    const ended =
      stopReason && stopReason !== "stop" && stopReason !== "toolUse";
    // A reply of calls only, except where the chat stands.
    if (entry.id !== leaf && !ended && plainText(content).trim() === "") {
      return false;
    }
  }
  const role = entry.type === "message" ? entry.message.role : undefined;
  switch (filter) {
    case "user-only":
      return role === "user";
    case "no-tools":
      return !isBookkeeping(entry) && role !== "toolResult";
    case "labeled-only":
      return label !== undefined;
    case "all":
      return entry.type !== "usage";
    default:
      return !isBookkeeping(entry) && entry.type !== "usage";
  }
}

/** The rows of a chat's tree; the branch the agent sees comes first. */
export function treeView(
  sm: Pick<SessionManager, "getTree" | "getLeafId" | "getBranch">,
  filter: TreeFilter,
  search: string,
  said: Said,
  namedAt: (id: string) => number | undefined = () => undefined,
): TreeView {
  const leaf = sm.getLeafId();
  // getBranch() without an id reads from the leaf, and an empty leaf has none.
  const active = new Set(
    leaf === null ? [] : sm.getBranch(leaf).map((entry) => entry.id),
  );
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const first = (nodes: readonly SessionTreeNode[]) => {
    const at = nodes.findIndex((node) => active.has(node.entry.id));
    return at <= 0
      ? [...nodes]
      : [nodes[at] as SessionTreeNode, ...nodes.filter((_, i) => i !== at)];
  };

  // Every shown node, under the nearest shown one above it. No recursion: a
  // chat is one long line, thousands of entries deep.
  const calls: Calls = new Map();
  const under = new Map<string | null, SessionTreeNode[]>([[null, []]]);
  let here: string | null = null;
  const walk: { node: SessionTreeNode; above: string | null }[] = first(
    sm.getTree(),
  )
    .reverse()
    .map((node) => ({ node, above: null }));
  for (let next = walk.pop(); next; next = walk.pop()) {
    const { node } = next;
    let { above } = next;
    const { entry } = node;
    if (entry.type === "message" && entry.message.role === "assistant") {
      for (const part of entry.message.content) {
        if (part.type === "toolCall") {
          calls.set(part.id, { name: part.name, args: part.arguments });
        }
      }
    }
    if (
      shown(entry, filter, leaf, node.label) &&
      (words.length === 0 ||
        words.every((word) => searchText(node, said).includes(word)))
    ) {
      under.get(above)?.push(node);
      above = entry.id;
      under.set(above, []);
      if (active.has(entry.id)) here = entry.id;
    }
    for (const child of first(node.children).reverse()) {
      walk.push({ node: child, above });
    }
  }

  // The levels, as pi sets them: one more under a branch point, and one more
  // for what follows the first row of a branch.
  const roots = under.get(null) ?? [];
  const many = roots.length > 1;
  const rows: TreeRow[] = [];
  interface Place {
    node: SessionTreeNode;
    above: string | null;
    level: number;
    branched: boolean;
    last: boolean;
    root: boolean;
    guides: readonly { at: number; on: boolean }[];
  }
  const place: Place[] = roots
    .map((node, i) => ({
      node,
      above: null,
      level: many ? 1 : 0,
      branched: many,
      last: i === roots.length - 1,
      root: many,
      guides: [],
    }))
    .reverse();
  for (let next = place.pop(); next; next = place.pop()) {
    const { node, above, level, branched, last, root, guides } = next;
    const shown = many ? Math.max(0, level - 1) : level;
    const connector = branched && !root;
    const lines = Array.from({ length: shown }, () => " ");
    for (const { at, on } of guides) if (on && at < shown) lines[at] = "│";
    if (connector && shown > 0) lines[shown - 1] = last ? "└" : "├";
    const { entry, label } = node;
    const named = label === undefined ? undefined : namedAt(entry.id);
    rows.push({
      id: entry.id,
      lines: lines.join(""),
      ...describe(entry, said, calls),
      ...(label === undefined ? {} : { label }),
      ...(named === undefined ? {} : { namedAt: named }),
      above,
      on: active.has(entry.id),
    });
    const children = under.get(entry.id) ?? [];
    const splits = children.length > 1;
    const childLevel = splits || (branched && level > 0) ? level + 1 : level;
    const childGuides = connector
      ? [...guides, { at: Math.max(0, shown - 1), on: !last }]
      : guides;
    for (let i = children.length - 1; i >= 0; i--) {
      place.push({
        node: children[i] as SessionTreeNode,
        above: entry.id,
        level: childLevel,
        branched: splits,
        last: i === children.length - 1,
        root: false,
        guides: childGuides,
      });
    }
  }
  return { rows, here };
}

/**
 * The row the chat shows at the tip of its active branch, without the rows:
 * treeView's `here` is the last shown entry on the branch from the root to the
 * leaf, and with the chat's own filter (`default`) walking that branch
 * backwards finds it. A search and the pane's `treeFilterMode` are not taken:
 * this is where the chat stands, not where the pane's filter put it.
 */
export function hereOf(
  sm: Pick<SessionManager, "getLeafId" | "getBranch">,
): string | null {
  const leaf = sm.getLeafId();
  if (leaf === null) return null;
  const branch = sm.getBranch(leaf);
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i] as SessionEntry;
    if (shown(entry, "default", leaf)) return entry.id;
  }
  return null;
}

/**
 * Where picking an entry leads, as in pi: a message that was sent goes back to
 * before it, with its text to send again; any other entry to just after it.
 */
export function pick(
  entry: SessionEntry,
  said: Said,
): { target: string | null; text?: string } {
  const sent =
    entry.type === "custom_message" ||
    (entry.type === "message" && entry.message.role === "user");
  return sent
    ? { target: entry.parentId, text: contentText(entry, said) }
    : { target: entry.id };
}

/** Whether going from the leaf to `target` changes nothing the agent reads. */
export function sameplace(
  sm: Pick<SessionManager, "getLeafId" | "getBranch">,
  target: string | null,
): boolean {
  const leaf = sm.getLeafId();
  if (leaf === target) return true;
  if (leaf === null) return false;
  const path = sm.getBranch(leaf);
  const at =
    target === null ? -1 : path.findIndex((entry) => entry.id === target);
  if (target !== null && at < 0) return false;
  return path
    .slice(at + 1)
    .every((entry) => isBookkeeping(entry) && entry.type !== "context_edit");
}

/** The full text of an entry, to copy; undefined when it has none. */
export function copyText(entry: SessionEntry, said: Said): string | undefined {
  const text =
    entry.type === "compaction" || entry.type === "branch_summary"
      ? entry.summary
      : contentText(entry, said) ||
        (entry.type === "message" && entry.message.role === "assistant"
          ? (entry.message.errorMessage ?? "")
          : "");
  return text.trim() ? text : undefined;
}

/** The mark in the chat where a person went to another point. */
export function moveLine(
  entry: SessionEntry,
  options: {
    said: Said;
    /** The entry is on the branch the chat leaves. */
    back: boolean;
    left: number;
    summary?: string;
  },
): Line {
  const text = oneLine(
    contentText(entry, options.said) ||
      describe(entry, options.said, new Map()).text,
  );
  const short =
    text.length > LINE_MAX ? `${text.slice(0, LINE_MAX).trimEnd()}…` : text;
  const sent = pick(entry, options.said).target !== entry.id;
  const where = `"${short}"`;
  const count = `${options.left} ${options.left === 1 ? "message" : "messages"}`;
  return {
    text: [
      options.back
        ? `Went back to ${sent ? "before " : ""}${where}`
        : `Went to another branch, ${sent ? "before" : "at"} ${where}`,
      ...(options.left > 0
        ? [`${count} ${options.summary ? "summarized" : "kept in the tree"}`]
        : []),
    ].join(" · "),
    level: "info",
    ...(options.summary ? { more: options.summary } : {}),
  };
}
