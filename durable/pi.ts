/**
 * pi's own functions for a host without pi's packages. scripts/pack-pc.sh
 * bundles this one file with what it imports; every other file of the archive
 * goes out as it is. The deep paths keep pi's TUI and SDKs out of the bundle.
 */
import {
  promptCacheLifetime,
  readBackgroundWorkPolicy,
} from "@cad0p/pi-background-work/policy";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type {
  CacheWarmingMode,
  ContextUsage,
  SessionManager as PiSessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bindPi } from "../extensions/navigate-tree/pi-kit.ts";
import { calculateCost } from "../node_modules/@earendil-works/pi-ai/dist/models.js";
import {
  isContextOverflow,
  isRecoverableLength,
} from "../node_modules/@earendil-works/pi-ai/dist/utils/overflow.js";
import {
  collectEntriesForBranchSummary,
  prepareBranchEntries,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/branch-summarization.js";
import {
  calculateContextTokens,
  estimateProjectedContextTokens,
  estimateTokens,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js";
import { convertToLlm } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/messages.js";
import {
  buildSessionContext,
  buildSessionProjection,
  getLatestCompactionEntry,
  SessionManager,
  sessionEntryToContextMessages,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js";
import { SettingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js";
import { orderToolResults } from "../node_modules/@earendil-works/pi-durable/dist/harness/context.js";
import type { ChatKit } from "./chat.ts";

/** AgentSession.getContextUsage(), on a session without an AgentSession. */
function contextUsage(
  sm: PiSessionManager,
  model: Model<Api>,
): ContextUsage | undefined {
  const contextWindow = model.contextWindow ?? 0;
  if (contextWindow <= 0) return undefined;
  const projection = sm.buildSessionProjection();
  const branch = sm.getBranch();
  const compaction = getLatestCompactionEntry(branch);
  if (compaction) {
    // A reply from before the compaction says nothing about the context now.
    const measured = new Set(
      projection.entries
        .filter((entry) =>
          entry.messages.some(
            (message) =>
              message.role === "assistant" &&
              message.stopReason !== "aborted" &&
              message.stopReason !== "error" &&
              calculateContextTokens(message.usage) > 0,
          ),
        )
        .map((entry) => entry.sourceEntry.id),
    );
    const at = branch.findIndex((entry) => entry.id === compaction.id);
    if (!branch.slice(at + 1).some((entry) => measured.has(entry.id))) {
      return { tokens: null, contextWindow, percent: null };
    }
  }
  const { tokens } = estimateProjectedContextTokens(projection, branch);
  return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
}

/**
 * pi's answer for a configured `cacheWarming` (pi-kit.ts, #179): a manager
 * holding only that value, so pi's getter validates it and falls back to pi's
 * own default. A pi below the peer floor has neither, and warmed nothing once
 * a reply ended — "streaming" states that.
 */
function resolveCacheWarmingMode(configured: unknown): string {
  try {
    return SettingsManager.inMemory(
      typeof configured === "string"
        ? { cacheWarming: configured as CacheWarmingMode }
        : {},
    ).getCacheWarmingMode();
  } catch {
    return "streaming";
  }
}

/** Bind the core to pi, with the person's settings from the host. */
export function bindCore(options: {
  agentDir: string;
  settings: () => Record<string, unknown>;
}): ChatKit {
  const settings = () => SettingsManager.inMemory(options.settings());
  bindPi({
    buildSessionContext,
    buildSessionProjection,
    CONFIG_DIR_NAME: ".pi",
    calculateContextTokens,
    calculateCost,
    collectEntriesForBranchSummary,
    convertToLlm,
    createPiSettings: settings,
    estimateTokens,
    getAgentDir: () => options.agentDir,
    isContextOverflow,
    isRecoverableLength,
    prepareBranchEntries,
    resolveCacheWarmingMode,
    sessionEntryToContextMessages,
    sessionHost: {
      liveSettings: settings,
      // The context goes out from the mirror at every request.
      ownsSession: () => true,
      refreshAgentMessages: () => true,
      emitSessionTree: async () => true,
    },
    Type,
  });
  return {
    createSession(cwd, id) {
      const sm = SessionManager.inMemory(cwd);
      sm.newSession({ id });
      return sm;
    },
    convertToLlm: (messages) => convertToLlm(messages) as Message[],
    sessionEntryToContextMessages,
    orderToolResults: (messages) => orderToolResults(messages),
    contextUsage,
    promptCacheLifetime,
    readBackgroundWorkPolicy: (policy) =>
      readBackgroundWorkPolicy({ ...policy, agentDir: options.agentDir }),
  };
}
