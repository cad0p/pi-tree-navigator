/**
 * The fork list, asked for from outside the pane: pi's `doubleEscapeAction: "fork"`
 * and a "/" name both open the tree on the person's own messages, and the pane is
 * the one part that can draw them. An ask names the chat it is for: two chats side by
 * side never flip together, and an ask a pane drew is not left waiting for the next one.
 */

/** The ask no pane has drawn yet: the chat it is for, and which list.
 * `undefined` once a pane for that chat has drawn it. */
let pending: { session: string; fork: boolean } | undefined;
const listeners = new Map<
  symbol,
  { session: string; tell: (fork: boolean) => void }
>();

function ask(session: string, fork: boolean): void {
  let drawn = false;
  for (const each of listeners.values()) {
    if (each.session !== session) continue;
    each.tell(fork);
    drawn = true;
  }
  // A pane that drew it is the only one that needed it.
  pending = drawn ? undefined : { session, fork };
}

/** Open the pane on the person's own messages, to fork from one. */
export function askForFork(session: string): void {
  ask(session, true);
}

/** Open the pane as pi's "/tree" does: every row, the filter's choice. */
export function askForTree(session: string): void {
  ask(session, false);
}

/** The ask a pane of `session` that has just appeared must draw; undefined when none waits. */
export function takeForkAsk(session: string): boolean | undefined {
  if (pending?.session !== session) return undefined;
  const asked = pending.fork;
  pending = undefined;
  return asked;
}

/** Told while a pane of `session` is on screen, so an ask reaches one already open. */
export function onForkAsk(
  session: string,
  tell: (fork: boolean) => void,
): () => void {
  const id = Symbol("fork-ask");
  listeners.set(id, { session, tell });
  return () => {
    listeners.delete(id);
  };
}
