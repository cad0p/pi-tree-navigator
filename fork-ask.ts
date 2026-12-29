/**
 * The fork list, asked for from outside the pane: pi's `doubleEscapeAction: "fork"`
 * and a "/" name both open the tree on the person's own messages, and the pane is
 * the one part that can draw them. An ask names the chat it is for, so two chats side
 * by side never flip together; and it lasts until the pane that drew it goes away or
 * the person asks for the whole tree, so a pane that is drawn again (Pi Roam rebuilds
 * it when an answer lands) comes back as the list they asked for, not as the tree.
 */

/** The ask standing for a chat, until its pane goes away or the whole tree is asked for. */
const pending = new Map<string, boolean>();
const listeners = new Map<
  symbol,
  { session: string; tell: (fork: boolean) => void }
>();

function ask(session: string, fork: boolean): void {
  pending.set(session, fork);
  for (const each of listeners.values()) {
    if (each.session === session) each.tell(fork);
  }
}

/** Open the pane on the person's own messages, to fork from one. */
export function askForFork(session: string): void {
  ask(session, true);
}

/** Open the pane as pi's "/tree" does: every row, the filter's choice. */
export function askForTree(session: string): void {
  ask(session, false);
}

/** What a pane of `session` that has just appeared must draw; undefined when nothing was asked. */
export function takeForkAsk(session: string): boolean | undefined {
  return pending.get(session);
}

/** The pane of `session` is gone: the ask was for it, not for the next one. */
export function forgetForkAsk(session: string): void {
  pending.delete(session);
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
