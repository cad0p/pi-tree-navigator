/**
 * The pi runner behind an extension's context. pi has no public way to emit
 * an event to the other extensions, so `ExtensionRunner.createContext` notes
 * which runner made each context: a handler's `ctx` always leads to the
 * runner that called it, whatever started the turn (#124).
 */
import { ExtensionRunner } from "@earendil-works/pi-coding-agent";
import type { SessionHost } from "./pi-kit.ts";

// On globalThis and on the prototype, not in this module: pi loads the
// extension anew for every subagent and /reload, and all copies share the one
// wrapper and its map (#99). Change the shape, change both names.
const RUNNERS_KEY = Symbol.for("pi-tree-navigator.ctx-runner.v1");
const WRAPPED_KEY = Symbol.for("pi-tree-navigator.create-context-wrapped.v1");

function runners(): WeakMap<object, ExtensionRunner> {
  const shared = globalThis as { [RUNNERS_KEY]?: WeakMap<object, never> };
  shared[RUNNERS_KEY] ??= new WeakMap();
  return shared[RUNNERS_KEY];
}

export function rememberRunners(): void {
  const proto = ExtensionRunner.prototype as ExtensionRunner & {
    [WRAPPED_KEY]?: true;
  };
  if (proto[WRAPPED_KEY] || typeof proto.createContext !== "function") return;
  const createContext = proto.createContext;
  const map = runners();
  proto.createContext = function (this: ExtensionRunner, ...args) {
    const ctx = createContext.apply(this, args);
    map.set(ctx, this);
    return ctx;
  };
  proto[WRAPPED_KEY] = true;
}

/** The core's view of the running session, on pi. */
export const piSessionHost: SessionHost = {
  // The `session_tree` event pi's own `navigateTree` emits after
  // `branchWithSummary` (#79). False when the runner is unreachable or throws;
  // the rewind itself is already complete either way.
  async emitSessionTree(ctx, sm, oldLeafId, summaryId) {
    const runner = runners().get(ctx);
    const summaryEntry = sm.getEntry(summaryId);
    if (typeof runner?.emit !== "function") return false;
    if (summaryEntry?.type !== "branch_summary") return false;
    try {
      await runner.emit({
        type: "session_tree",
        newLeafId: sm.getLeafId(),
        oldLeafId,
        summaryEntry,
        fromExtension: true,
      });
      return true;
    } catch {
      return false;
    }
  },
};
