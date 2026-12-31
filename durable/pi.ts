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
  ContextUsage,
  SessionManager as PiSessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bindPi } from "../extensions/navigate-tree/pi-kit.ts";
import {
  evaluateCacheWarming,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
} from "../node_modules/@earendil-works/pi-ai/dist/cache-warming.js";
import { calculateCost } from "../node_modules/@earendil-works/pi-ai/dist/models.js";
import {
  isContextOverflow,
  isRecoverableLength,
} from "../node_modules/@earendil-works/pi-ai/dist/utils/overflow.js";
import { getCurrentSystemMessage } from "../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js";
import {
  collectEntriesForBranchSummary,
  generateBranchSummary,
  prepareBranchEntries,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/branch-summarization.js";
import {
  calculateContextTokens,
  estimateProjectedContextTokens,
  estimateTokens,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js";
import { convertToLlm } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/messages.js";
import { serializeSessionBranch } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/session-export.js";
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

/** Bind the core to pi, with the person's settings from the host. */
export function bindCore(options: {
  agentDir: string;
  settings: () => Record<string, unknown>;
}): ChatKit {
  const settings = () => SettingsManager.inMemory(options.settings());
  /** What a chat does once one of its rewinds has landed. */
  const rewound = new WeakMap<object, () => Promise<void>>();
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
    evaluateCacheWarming,
    getAgentDir: () => options.agentDir,
    getPromptCacheTtlMs,
    isCacheWarmingReplayable,
    isContextOverflow,
    isRecoverableLength,
    prepareBranchEntries,
    sessionHost: {
      liveSettings: settings,
      // The context goes out from the mirror at every request.
      ownsSession: () => true,
      refreshAgentMessages: () => true,
      emitSessionTree: async (sm) => {
        await rewound.get(sm)?.();
        return true;
      },
    },
    Type,
  });
  return {
    createSession(cwd, id) {
      const sm = SessionManager.inMemory(cwd);
      sm.newSession({ id });
      return sm;
    },
    onRewound(sm, then) {
      rewound.set(sm, then);
    },
    convertToLlm: (messages) => convertToLlm(messages) as Message[],
    sessionEntryToContextMessages,
    orderToolResults: (messages) => orderToolResults(messages),
    currentSystemMessage: (messages) => getCurrentSystemMessage(messages),
    estimateTokens: (message) => estimateTokens(message),
    contextUsage,
    promptCacheLifetime,
    serializeBranch: (sm) => serializeSessionBranch(sm as PiSessionManager),
    async summarizeBranch(
      sm,
      from,
      to,
      { model, stream, signal, instructions },
    ) {
      const { entries } = collectEntriesForBranchSummary(sm, from, to);
      if (entries.length === 0) return undefined;
      const own = settings();
      const result = await generateBranchSummary(entries, {
        model,
        signal,
        customInstructions: instructions,
        reserveTokens: own.getBranchSummarySettings().reserveTokens,
        streamFn: stream,
        retry: own.getRetrySettings(),
      });
      if (result.aborted) return { aborted: true };
      if (result.error) return { error: result.error };
      return {
        summary: result.summary ?? "",
        details: {
          readFiles: result.readFiles ?? [],
          modifiedFiles: result.modifiedFiles ?? [],
        },
        usage: result.usage,
      };
    },
    readBackgroundWorkPolicy: (policy) =>
      readBackgroundWorkPolicy({ ...policy, agentDir: options.agentDir }),
  };
}
