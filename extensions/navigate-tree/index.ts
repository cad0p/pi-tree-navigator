/**
 * navigate-tree — agent-callable session tree navigation.
 *
 * See README “Implementation notes” for the user-facing narrative
 * (in-band summary turn, edits to the request, telling other extensions).
 * This file-level JSDoc carries only source-internal facts the README
 * doesn't.
 *
 * `/tree`-visible artifacts (empirical):
 *   • The abandoned branch of every rewind ends with the rewind tool
 *     call, its "accepted" result, the `navigate-tree-summary-request`
 *     instruction message, any hidden failed attempts, and the model's
 *     summary turn (labeled `branch:<newLabel>`); the active branch
 *     continues from the `branch_summary` with the `navigate-tree-rewind`
 *     continuation message.
 *   • Dangling tool_use on the anchor entry whose original
 *     tool_results were cut off by the rewind. Anthropic accepts this
 *     — the dangling tool_use is buffered behind the branch_summary's
 *     user-text rendering and the API doesn't reject it. No walk-up
 *     logic at anchor time.
 *
 * `ExtensionRunner.prototype.createContext` is wrapped once per process
 * (pi-session.ts), for every session in it: the way to the runner that emits
 * `session_tree` after a rewind. If pi renames it, a rewind still works, the
 * person gets one notice and `historyRewriteNotified` is false.
 *
 * `InteractiveMode.prototype.queueCompactionMessage` and
 * `navigateTree` and `abort` of `AgentSession.prototype` are wrapped the same
 * way (pi-waiting.ts): a message written while `/tree` summarizes goes out also
 * when that summary fails or is cancelled. If pi renames one, the message waits
 * for the next move, as in pi alone.
 *
 * `restoreQueuedMessagesToEditor({ abort: true })` and `abortBranchSummary` are
 * wrapped too (pi-stood.ts): a Stop keeps what waited in the chat as the
 * person's own messages instead of joining them into the box. If a name there
 * is not the shape it expects, pi's own Stop behaviour stays.
 *
 * Verified against pi 1.12.0 via `scripts/pi-upstream-probe.mjs`.
 * pi builds every request from the session; request-view.ts edits it in
 * the public `context_with_system` event, with no reflection. The rewind summary is written in-band by the live model
 * (#80): no out-of-loop summarization request exists.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  coreTestHooks,
  createNavigateTreeCore,
  type NavigateTreeDeps,
  type ReadEnv,
} from "./core.ts";
import "./pi-bind.ts";
import { rememberRunners } from "./pi-session.ts";
import { registerStood } from "./pi-stood.ts";
import { registerWaiting } from "./pi-waiting.ts";
import { registerRows } from "./rows.ts";

export * from "./core.ts";
export { wrapPlainLine } from "./rows.ts";

/** pi's entry point: the factory bound to the live process environment. */
export default function (pi: ExtensionAPI) {
  return createNavigateTreeExtension(pi, (name) => process.env[name]);
}

export function createNavigateTreeExtension(
  pi: ExtensionAPI,
  readEnv: ReadEnv,
  deps: NavigateTreeDeps = {},
) {
  rememberRunners();
  createNavigateTreeCore(pi, readEnv, deps);
  registerRows(pi);
  registerWaiting(pi);
  registerStood(pi);
}

/**
 * Non-stable testing-only hooks. **Do NOT import in production code.**
 *
 * The `__` prefix and individual member names are subject to change in any
 * release without a semver-major bump. Intended exclusively for hermetic
 * tests within this package; the hooks reach into module-internal state and
 * are not designed for external consumption.
 *
 * If you found this via `node_modules` archaeology, you're holding it
 * wrong — use the registered tool surface (`navigate_tree`) instead.
 */
export const __testHooks = coreTestHooks;
