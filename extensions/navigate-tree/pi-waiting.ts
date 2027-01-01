/**
 * A message written while `/tree` summarizes the branch that is left.
 *
 * pi's screen keeps it above the box and sends it once the chat has moved.
 * When the summary fails or is cancelled pi sends nothing, and the message
 * waits for the next move or compaction. Here it goes out then too, from the
 * place where the chat still is. pi tells nobody that such a summary ended, so
 * two methods are wrapped: `AgentSession.navigateTree`, whose end is the
 * summary's, and `InteractiveMode.queueCompactionMessage`, which puts the
 * message there. The sending is pi's own `flushCompactionQueue`: it empties the list
 * before it sends, so a message goes out once whoever calls it first.
 *
 * pi has that list in memory only. The text is therefore written to the
 * session too, and one that was never sent is put back into the box when the
 * session is opened again.
 */
import {
  AgentSession,
  type ExtensionAPI,
  InteractiveMode,
  type SessionEntry,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";

/** The session entry of a message that waits for a summary. */
export const WAITING_KIND = "navigate-tree-waiting";

// On the prototype and once per process, as in pi-session.ts.
const WRAPPED_KEY = Symbol.for("pi-tree-navigator.queue-wrapped.v1");
const MOVES_KEY = Symbol.for("pi-tree-navigator.moves.v1");
const CLOSING_KEY = Symbol.for("pi-tree-navigator.closing-sessions.v1");

/** The move each session is making; settled when it has ended, never rejected. */
function moves(): WeakMap<object, Promise<void>> {
  const shared = globalThis as { [MOVES_KEY]?: WeakMap<object, Promise<void>> };
  shared[MOVES_KEY] ??= new WeakMap();
  return shared[MOVES_KEY];
}

/** Sessions that pi closes: that cancels their summary too, and sends nothing. */
function closing(): WeakSet<object> {
  const shared = globalThis as { [CLOSING_KEY]?: WeakSet<object> };
  shared[CLOSING_KEY] ??= new WeakSet();
  return shared[CLOSING_KEY];
}

/** What is used of pi's screen; private there. scripts/pi-upstream-probe.mjs checks the names. */
interface Screen {
  readonly session: {
    readonly isCompacting: boolean;
    readonly _branchSummaryAbortController?: AbortController;
    readonly sessionManager: SessionManager;
  };
  queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
  flushCompactionQueue(options: { willRetry: boolean }): Promise<void>;
}

/** Send what waits once the summary has ended, however it ended. */
async function sendAfterSummary(screen: Screen): Promise<void> {
  const { session } = screen;
  for (let move = moves().get(session); move; move = moves().get(session)) {
    await move;
    // pi goes first: after a move it draws the chat anew and then sends.
    await new Promise((resolve) => setImmediate(resolve));
  }
  // A compaction has begun: pi sends at its end.
  if (session.isCompacting) return;
  // pi quits or opens another session; the text comes back with this one.
  if (screen.session !== session || closing().has(session.sessionManager)) {
    return;
  }
  await screen.flushCompactionQueue({ willRetry: false });
}

type Mover = {
  navigateTree(
    ...args: Parameters<AgentSession["navigateTree"]>
  ): Promise<Awaited<ReturnType<AgentSession["navigateTree"]>>>;
};

export function sendWaitingMessages(
  proto = InteractiveMode.prototype as unknown as Screen,
  mover: Mover = AgentSession.prototype,
): void {
  const marked = proto as Screen & { [WRAPPED_KEY]?: true };
  const queue = proto.queueCompactionMessage;
  const navigate = mover.navigateTree;
  if (
    marked[WRAPPED_KEY] ||
    typeof queue !== "function" ||
    typeof navigate !== "function"
  ) {
    return;
  }
  mover.navigateTree = function (this: object, ...args) {
    const result = navigate.apply(this as AgentSession, args);
    // A second move is refused while one runs: the first one's end counts.
    if (!moves().has(this)) {
      const over = () => void moves().delete(this);
      moves().set(this, result.then(over, over));
    }
    return result;
  };
  proto.queueCompactionMessage = function (this: Screen, text, mode) {
    queue.call(this, text, mode);
    // A compaction sends what waits at every end by itself.
    if (!this.session._branchSummaryAbortController) return;
    this.session.sessionManager.appendCustomEntry(WAITING_KIND, { text });
    // What can't be sent stays above the box, as pi's own sending leaves it.
    sendAfterSummary(this).catch(() => {});
  };
  marked[WRAPPED_KEY] = true;
}

function textOf(content: string | readonly { type: string }[]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => ("text" in part ? String(part.text) : ""))
    .join("\n");
}

/**
 * The messages that waited and never reached the chat. One is there when a
 * later message of the person holds its text (alt+up joins several into one);
 * otherwise each later message counts for the oldest, since pi or the person
 * may have changed the words.
 */
export function neverSent(entries: readonly SessionEntry[]): string[] {
  let waiting: string[] = [];
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === WAITING_KIND) {
      waiting.push((entry.data as { text: string }).text);
    } else if (
      waiting.length > 0 &&
      entry.type === "message" &&
      entry.message.role === "user"
    ) {
      const sent = textOf(entry.message.content);
      const left = waiting.filter((text) => !sent.includes(text));
      waiting = left.length < waiting.length ? left : waiting.slice(1);
    }
  }
  return waiting;
}

/** Put what was never sent back into the box of a session opened again. */
export function registerWaiting(pi: ExtensionAPI): void {
  sendWaitingMessages();
  pi.on("session_shutdown", (_event, ctx) => {
    closing().add(ctx.sessionManager);
  });
  pi.on("session_start", ({ reason }, ctx) => {
    closing().delete(ctx.sessionManager);
    if (!ctx.hasUI || (reason !== "startup" && reason !== "resume")) return;
    const lost = neverSent(ctx.sessionManager.getEntries());
    if (lost.length === 0) return;
    const typed = ctx.ui.getEditorText();
    ctx.ui.setEditorText(
      [...lost, typed].filter((text) => text.trim()).join("\n\n"),
    );
    ctx.ui.notify(
      "pi closed before your waiting message was sent: it is back in the box",
      "info",
    );
  });
}
