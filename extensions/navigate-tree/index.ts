/**
 * navigate-tree — agent-callable session tree navigation.
 *
 * See README “Implementation notes” for the user-facing narrative
 * (in-band summary turn, same-loop context refresh, reflection
 * bootstrap). This file-level JSDoc carries only source-internal facts
 * the README doesn't.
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
 * Reflection bootstrap replicates pi's own slash-command line
 * verbatim (kept symmetric so a pi rename here surfaces as the
 * runtime warning rather than silently drifting):
 *
 *   this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
 *
 * Risks of the reflection approach:
 *   • If pi switches either of the two fields this extension reads —
 *     `AgentSession.prototype.prompt` or `agent.state.messages` —
 *     to ES `#` private fields, this breaks fundamentally.
 *   • If pi renames or restructures any of these fields, this breaks.
 *   • `AgentSession._extensionRunner` (#79) is read only to emit
 *     `session_tree` after a rewind; losing it degrades silently
 *     (`historyRewriteNotified: false`, history mirrors stay stale).
 *   • Patches `AgentSession.prototype.prompt` globally on import; not
 *     reversible without a process restart; affects every session in
 *     the pi process, including sessions that never call
 *     `navigate_tree`.
 *
 * Verified against pi 1.3.0 via `scripts/pi-upstream-probe.mjs`.
 * In-loop context refresh runs through the public `context` extension
 * event (see `buildContextMessages`), not `agent.prepareNextTurn*`
 * reflection. The rewind summary is written in-band by the live model
 * (#80): no out-of-loop summarization request exists.
 */

import {
  calculateCost,
  isContextOverflow,
  isRecoverableLength,
} from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  buildSessionProjection,
  CONFIG_DIR_NAME,
  calculateContextTokens,
  collectEntriesForBranchSummary,
  convertToLlm,
  type ExtensionAPI,
  estimateTokens,
  getAgentDir,
  prepareBranchEntries,
  SettingsManager,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  coreTestHooks,
  createNavigateTreeCore,
  type NavigateTreeDeps,
  type ReadEnv,
} from "./core.ts";
import { bindPi } from "./pi-kit.ts";
import {
  patchAgentSessionPrototype,
  piSessionHost,
  sessionTestHooks,
} from "./pi-session.ts";
import { registerRows } from "./rows.ts";

export * from "./core.ts";
export { MAX_SESSION_REFS } from "./pi-session.ts";
export { wrapPlainLine } from "./rows.ts";

bindPi({
  buildSessionContext,
  buildSessionProjection,
  CONFIG_DIR_NAME,
  calculateContextTokens,
  calculateCost,
  collectEntriesForBranchSummary,
  convertToLlm,
  createPiSettings: (...args) => SettingsManager.create(...args),
  estimateTokens,
  getAgentDir,
  isContextOverflow,
  isRecoverableLength,
  prepareBranchEntries,
  sessionEntryToContextMessages,
  sessionHost: piSessionHost,
  Type,
});

/** pi's entry point: the factory bound to the live process environment. */
export default function (pi: ExtensionAPI) {
  return createNavigateTreeExtension(pi, (name) => process.env[name]);
}

export function createNavigateTreeExtension(
  pi: ExtensionAPI,
  readEnv: ReadEnv,
  deps: NavigateTreeDeps = {},
) {
  patchAgentSessionPrototype();
  createNavigateTreeCore(pi, readEnv, deps);
  registerRows(pi);
}

/**
 * Non-stable testing-only hooks. **Do NOT import in production code.**
 *
 * The `__` prefix and individual member names are subject to change in any
 * release without a semver-major bump. Intended exclusively for hermetic
 * tests within this package; the hooks reach into module-internal state
 * (the `AgentSession.prototype` patch, the `seenSessions` WeakSet, the
 * `sessionInstances` array) and are
 * not designed for external consumption.
 *
 * If you found this via `node_modules` archaeology, you're holding it
 * wrong — use the registered tool surface (`navigate_tree`) instead.
 */
export const __testHooks = { ...sessionTestHooks, ...coreTestHooks };
