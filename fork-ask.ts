/**
 * The fork list, asked for from outside the pane: pi's `doubleEscapeAction: "fork"`
 * and a "/" name both open the tree on the person's own messages, and the pane is
 * the one part that can draw them. A question asked while no pane is on screen is
 * kept until one is; an ask that arrives while it is on screen reaches it at once.
 */

/** What the pane was last asked for: the fork list, the whole tree, or nothing yet. */
let pending: boolean | undefined;
const listeners = new Set<(fork: boolean) => void>();

function ask(fork: boolean): void {
  pending = fork;
  for (const tell of listeners) tell(fork);
}

/** Open the pane on the person's own messages, to fork from one. */
export function askForFork(): void {
  ask(true);
}

/** Open the pane as pi's "/tree" does: every row, the filter's choice. */
export function askForTree(): void {
  ask(false);
}

/** The ask a pane that has just appeared must draw; undefined when none waits. */
export function takeForkAsk(): boolean | undefined {
  const asked = pending;
  pending = undefined;
  return asked;
}

/** Told while the pane is on screen, so an ask reaches one already open. */
export function onForkAsk(tell: (fork: boolean) => void): () => void {
  listeners.add(tell);
  return () => {
    listeners.delete(tell);
  };
}
