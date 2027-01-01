/**
 * A message that waited stands in the chat when the run is stopped.
 *
 * pi's own Stop gathers everything that waited into the message box: Esc and
 * an extension's `ctx.abort()` (a session closing too) all end in
 * `InteractiveMode.restoreQueuedMessagesToEditor({ abort: true })`, which joins
 * every steering and follow-up text into ONE editor text. A move in the tree
 * calls that method WITHOUT the option and keeps pi's behaviour: it is a move,
 * not a Stop, and nothing of it is a decision of the person's. Here each of them
 * instead becomes the person's own message in the chat, in the order it was
 * written, and the box is left exactly as it was — a draft in it stays a draft.
 * Nothing is sent: the run is stopped and no request goes out.
 *
 * They are real session entries, so the person's next message reads them all in
 * one request without a path of its own, a session opened again shows them, and
 * Enter on an empty box goes on with them. "Go on" without new text is pi's own
 * retry call (`agent.continue()`, the one after a provider error); it is
 * reached through `AgentSession._startRun`, the only way into a run — it marks
 * the session busy, checks compaction, emits `before_agent_start` and runs the
 * post-run loop. `_prepareRun` is wrapped so that run starts with no message of
 * its own.
 *
 * A Stop during a branch summary or a compaction is the same rule: the texts
 * leave pi's compaction list before it is aborted, so the send that #248 added
 * finds nothing and they stand in the chat like any other. Alt+Up (`dequeue`)
 * does not come through the abort path and keeps pi's behaviour.
 *
 * What pi's screen holds in memory only is written down: one
 * `navigate-tree-stood` entry in front of each message says it stood after a
 * Stop, so the line and Enter work in a session opened again. They are markers
 * only, never sent to the model.
 *
 * Every name and shape below is checked; one that is not the expected shape
 * makes this file step aside quietly and pi's own Stop behaviour stays.
 * `scripts/pi-upstream-probe.mjs` checks the names against a pi version.
 */
import {
  AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  InteractiveMode,
  type SessionEntry,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { neverSent, WAITING_KIND } from "./pi-waiting.ts";

/** The session entry that marks a message a Stop put into the chat. */
export const STOOD_KIND = "navigate-tree-stood";

/** What the dim line above the box says while such messages stand at the end. */
export const GO_ON_HINT = "Press Enter to go on with them";

// On the prototypes and once per process, as in pi-session.ts and pi-waiting.ts.
const WRAPPED_KEY = Symbol.for("pi-tree-navigator.stood-wrapped.v1");
const RUN_WRAPPED_KEY = Symbol.for("pi-tree-navigator.stood-run-wrapped.v1");
const GO_ON = Symbol.for("pi-tree-navigator.stood-go-on.v1");
const WIDGET_KEY = "navigate-tree-stood";

interface UserMessage {
  role: "user";
  content: { type: "text"; text: string }[];
  timestamp: number;
}

interface Trigger {
  messageType: string;
  prompt?: string;
  images?: unknown;
  [GO_ON]?: true;
}

/** What is used of pi's session; the rest is private there. */
interface Session {
  readonly isIdle: boolean;
  readonly isStreaming: boolean;
  steer(text: string): void;
  abort(): Promise<void>;
  waitForIdle?(): Promise<void>;
  _refreshFinalizedContext?(): void;
  _startRun?(trigger: Trigger): Promise<void>;
  _prepareRun?(trigger: Trigger): Promise<readonly unknown[]>;
  _validateModelAndAuth?(): Promise<void>;
}

/** What is used of pi's screen; private there. */
interface Screen {
  readonly session: Session;
  readonly sessionManager: SessionManager;
  readonly defaultEditor?: {
    onSubmit?: (text: string) => unknown;
    onEscape?: () => void;
  };
  readonly editor?: {
    getText?(): string;
    getExpandedText?(): string;
    setText?(text: string): void;
  };
  getAllQueuedMessages?(): {
    steering: readonly string[];
    followUp: readonly string[];
  };
  clearAllQueues?(): unknown;
  updatePendingMessagesDisplay?(): void;
  addMessageToChat?(message: UserMessage): void;
  showError?(text: string): void;
  ui?: { requestRender?(): void };
  restoreQueuedMessagesToEditor(options?: {
    abort?: boolean;
    currentText?: string;
  }): number;
  setupEditorSubmitHandler(): void;
  renderInitialMessages(): void;
}

/** What is used of pi's run entry points and its summary Stop; private there. */
interface Mover {
  _prepareRun?(trigger: Trigger): Promise<readonly unknown[]>;
  abortBranchSummary?(): void;
  sessionManager?: SessionManager;
}

/** What waits to stand: the texts of one Stop, in the order they were written. */
const owed = new WeakMap<SessionManager, string[]>();
/** The screen of a session manager, so an end that is not the Stop's can pay. */
const screens = new WeakMap<SessionManager, Screen>();
/** The context pi gave for a session, for the line above the box. */
const contexts = new WeakMap<SessionManager, ExtensionContext>();

/**
 * How many messages a Stop put into the chat still stand, unanswered, at the
 * end of the branch. Walks the branch back in the pairs this file writes.
 */
export function stoodAtEnd(entries: readonly SessionEntry[]): number {
  let stood = 0;
  for (let i = entries.length - 1; i > 0; i -= 2) {
    const message = entries[i];
    const mark = entries[i - 1];
    if (message?.type !== "message" || message.message.role !== "user") break;
    if (mark?.type !== "custom" || mark.customType !== STOOD_KIND) break;
    stood++;
  }
  return stood;
}

/** One dim line above the box while such messages stand there. */
function setLine(sm: SessionManager, show: boolean): void {
  const ctx = contexts.get(sm);
  if (!ctx?.hasUI || typeof ctx.ui?.setWidget !== "function") return;
  const widget = show
    ? (_tui: unknown, theme: { fg(color: string, text: string): string }) => ({
        render: () => [theme.fg("dim", GO_ON_HINT)],
      })
    : undefined;
  try {
    (
      ctx.ui.setWidget as (
        key: string,
        content: unknown,
        options?: unknown,
      ) => void
    ).call(ctx.ui, WIDGET_KEY, widget, { placement: "aboveEditor" });
  } catch {
    // An older host draws no line; the behaviour above is what matters.
  }
}

/** Whether the line stands, which is also whether Enter goes on. */
function stands(sm: SessionManager): boolean {
  const screen = screens.get(sm);
  if (screen && !screen.session.isIdle) return false;
  return stoodAtEnd(sm.getBranch()) > 0;
}

function refresh(sm: SessionManager): void {
  setLine(sm, stands(sm));
}

/**
 * A session that can't be written keeps pi's own last resort: the text goes
 * into the box, joined as pi joins it, the current draft kept below.
 */
function intoBox(screen: Screen, texts: readonly string[]): void {
  const editor = screen.editor;
  if (!editor?.setText) return;
  const current = editor.getExpandedText?.() ?? editor.getText?.() ?? "";
  editor.setText([...texts, current].filter((one) => one.trim()).join("\n\n"));
  screen.ui?.requestRender?.();
}

/**
 * Write down what a Stop takes out of pi's queues, so a CLI that is closed in
 * the moment before they reach the chat does not take them with it: the next
 * start finds them and puts them into the box (pi-waiting.ts's own rule). A
 * text that already waits there has its entry and gets no second one.
 */
function keepIfClosed(sm: SessionManager, texts: readonly string[]): void {
  const owedAlready = new Map<string, number>();
  for (const text of neverSent(sm.getEntries())) {
    owedAlready.set(text, (owedAlready.get(text) ?? 0) + 1);
  }
  for (const text of texts) {
    const count = owedAlready.get(text) ?? 0;
    if (count > 0) {
      owedAlready.set(text, count - 1);
      continue;
    }
    try {
      sm.appendCustomEntry(WAITING_KIND, { text });
    } catch {
      // The disk is full: the text still stands once the run has ended.
    }
  }
}

/** Put the messages that stood into the chat, each as the person's own. */
function stand(screen: Screen, texts: readonly string[]): void {
  const sm = screen.sessionManager;
  const kept: string[] = [];
  for (const text of texts) {
    const message: UserMessage = {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    };
    try {
      sm.appendCustomEntry(STOOD_KIND, { text });
      sm.appendMessage(message);
    } catch {
      kept.push(text);
      continue;
    }
    try {
      // pi's own drawing of a user message, above its own spacer.
      screen.addMessageToChat?.(message);
    } catch {
      // The session has it, which is what the next turn reads.
    }
  }
  // Whatever the session would not take goes back to the box, in one piece.
  if (kept.length > 0) intoBox(screen, kept);
  if (kept.length < texts.length) {
    // The session is the truth; the agent's own list must have them too, or
    // the next request would be built without them.
    screen.session._refreshFinalizedContext?.();
    screen.ui?.requestRender?.();
  }
  screen.updatePendingMessagesDisplay?.();
  refresh(sm);
}

/**
 * Give what waited its place in the chat, once nothing of the stopped run is
 * left to write. `abort()` resolves when the run and any summary have ended;
 * a run another extension started meanwhile pays at its own end.
 */
function pay(sm: SessionManager): void {
  const screen = screens.get(sm);
  const texts = owed.get(sm);
  if (!screen || !texts || texts.length === 0) return;
  if (!screen.session.isIdle) return;
  owed.delete(sm);
  stand(screen, texts);
}

/** pi's "carry on with no new text": a run over the transcript as it stands. */
async function goOn(screen: Screen): Promise<void> {
  const { session } = screen;
  if (typeof session._startRun !== "function") return;
  try {
    await session._validateModelAndAuth?.();
  } catch (error) {
    screen.showError?.(error instanceof Error ? error.message : String(error));
    return;
  }
  screens.set(screen.sessionManager, screen);
  const started = session._startRun({
    messageType: "user",
    prompt: "",
    images: undefined,
    [GO_ON]: true,
  });
  refresh(screen.sessionManager);
  try {
    await started;
  } catch (error) {
    // No run reached agent_start, so no settled end clears what stands.
    refresh(screen.sessionManager);
    screen.showError?.(error instanceof Error ? error.message : String(error));
  }
}

/** A Stop keeps what waited in the chat, in the order it was written. */
function wrapStop(proto: Screen): void {
  const restore = proto.restoreQueuedMessagesToEditor;
  // Not the shape this file needs: pi's own Stop stays, whole.
  if (
    typeof restore !== "function" ||
    typeof proto.getAllQueuedMessages !== "function" ||
    typeof proto.clearAllQueues !== "function" ||
    typeof proto.addMessageToChat !== "function"
  ) {
    return;
  }
  proto.restoreQueuedMessagesToEditor = function (this: Screen, options) {
    // Alt+Up, /fork and everything that is not a Stop: pi's own.
    if (!options?.abort) return restore.call(this, options);
    const queued = this.getAllQueuedMessages?.();
    const texts = [...(queued?.steering ?? []), ...(queued?.followUp ?? [])];
    if (texts.length === 0) return restore.call(this, options);
    const sm = this.sessionManager;
    screens.set(sm, this);
    // Nothing goes out and nothing stays queued: the run is stopped first.
    keepIfClosed(sm, texts);
    // The wrap above ran only because every one of these is there.
    this.clearAllQueues?.();
    this.updatePendingMessagesDisplay?.();
    owed.set(sm, [...(owed.get(sm) ?? []), ...texts]);
    // The stopped run's own last word (its aborted answer, a summary) is
    // written after this, so the messages stand only once it has ended.
    const stopped = this.session.abort?.();
    if (stopped) {
      void stopped.then(
        () => {
          pay(sm);
          refresh(sm);
        },
        () => {
          pay(sm);
          refresh(sm);
        },
      );
    } else {
      pay(sm);
    }
    return texts.length;
  };
}

/** Enter on an empty box goes on, only while those messages stand at the end. */
function wrapSubmit(proto: Screen): void {
  const setup = proto.setupEditorSubmitHandler;
  if (typeof setup !== "function") return;
  proto.setupEditorSubmitHandler = function (this: Screen) {
    setup.call(this);
    const editor = this.defaultEditor;
    const submit = editor?.onSubmit;
    if (!editor || typeof submit !== "function") return;
    editor.onSubmit = (text: string) => {
      // A message of the person's own, and today's empty Enter: pi's own.
      if (text.trim() || !this.session.isIdle || !stands(this.sessionManager)) {
        return submit.call(editor, text);
      }
      screens.set(this.sessionManager, this);
      return goOn(this);
    };
  };
}

/** pi draws the transcript again on startup, on a move and on a resume. */
function wrapRender(proto: Screen): void {
  const render = proto.renderInitialMessages;
  if (typeof render !== "function") return;
  proto.renderInitialMessages = function (this: Screen) {
    screens.set(this.sessionManager, this);
    render.call(this);
    refresh(this.sessionManager);
  };
}

/**
 * pi's own Stop during a session-tree summary: Esc there calls this, not the
 * restore path. What waited must stand here too, not go out (#248) and not go
 * back into the box (#249).
 */
function wrapSummaryStop(mover: Mover): void {
  const abortSummary = mover.abortBranchSummary;
  if (typeof abortSummary !== "function") return;
  mover.abortBranchSummary = function (this: Mover) {
    const sm = this.sessionManager;
    const screen = sm ? screens.get(sm) : undefined;
    const queued = screen?.getAllQueuedMessages?.();
    const texts = [...(queued?.steering ?? []), ...(queued?.followUp ?? [])];
    if (
      sm &&
      screen &&
      typeof screen.clearAllQueues === "function" &&
      texts.length > 0
    ) {
      keepIfClosed(sm, texts);
      screen.clearAllQueues?.();
      screen.updatePendingMessagesDisplay?.();
      owed.set(sm, [...(owed.get(sm) ?? []), ...texts]);
      // The summary writes nothing more once it is over; the messages follow it.
      const ended = screen.session.waitForIdle?.();
      if (!ended) {
        pay(sm);
      } else {
        void ended.then(
          () => {
            pay(sm);
            refresh(sm);
          },
          () => {
            pay(sm);
            refresh(sm);
          },
        );
      }
    }
    return abortSummary.call(this);
  };
}

/** The run that goes on carries no message of its own. */
function wrapRun(mover: Mover): void {
  const prepare = mover._prepareRun;
  const marked = mover as Mover & { [RUN_WRAPPED_KEY]?: true };
  if (marked[RUN_WRAPPED_KEY] || typeof prepare !== "function") return;
  mover._prepareRun = async function (this: Mover, trigger: Trigger) {
    const messages = await prepare.call(this, trigger);
    return trigger?.[GO_ON] ? [] : messages;
  };
  marked[RUN_WRAPPED_KEY] = true;
}

/**
 * Wrap pi's screen and session once per process. Every name is optional: a pi
 * whose shape is not this one keeps its own Stop behaviour.
 */
export function standMessages(
  screen: Screen = InteractiveMode.prototype as unknown as Screen,
  mover: Mover & object = AgentSession.prototype as unknown as Mover & object,
): void {
  const marked = screen as Screen & { [WRAPPED_KEY]?: true };
  if (!marked[WRAPPED_KEY]) {
    wrapStop(screen);
    wrapSubmit(screen);
    wrapRender(screen);
    marked[WRAPPED_KEY] = true;
  }
  wrapRun(mover);
  wrapSummaryStop(mover);
}

/** pi's entry point for this file: the wraps and the events that keep the line true. */
export function registerStood(pi: ExtensionAPI): void {
  standMessages();
  // The one the session really uses; pi only narrows the type a handler sees.
  const manager = (ctx: ExtensionContext) =>
    ctx.sessionManager as unknown as SessionManager;
  pi.on("session_start", (_event, ctx) => {
    contexts.set(manager(ctx), ctx);
    refresh(manager(ctx));
  });
  pi.on("agent_start", (_event, ctx) => {
    refresh(manager(ctx));
  });
  pi.on("agent_settled", (_event, ctx) => {
    pay(manager(ctx));
    refresh(manager(ctx));
  });
}
