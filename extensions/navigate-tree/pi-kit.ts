/**
 * What the core uses of pi, as live bindings: `bindPi` sets them once, before
 * the core runs. index.ts binds pi's own exports; another host binds the same
 * functions from the pi it has installed.
 *
 * Why not import pi in core.ts: a host that is not the pi CLI loads it from a
 * path where pi's packages do not resolve, and some of what the CLI needs (its
 * session object) has no counterpart there.
 */
import type * as PiAi from "@earendil-works/pi-ai";
import type * as Pi from "@earendil-works/pi-coding-agent";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type * as Typebox from "typebox";

/** The running session behind a session manager: what only the host can reach. */
export interface SessionHost {
  /** The settings the session decides from, when it can be reached. */
  liveSettings(
    sm: SessionManager,
  ):
    | Pick<Pi.SettingsManager, "getCacheWarmingMode" | "getCompactionSettings">
    | undefined;
  /** Whether the running session of `sm` can be reached. */
  ownsSession(sm: SessionManager): boolean;
  /** Reload the running session's messages after a branch; false when it cannot. */
  refreshAgentMessages(sm: SessionManager): boolean;
  /** Tell other extensions that the history was rewritten. */
  emitSessionTree(
    sm: SessionManager,
    oldLeafId: string | null,
    summaryId: string,
  ): Promise<boolean>;
}

/** Everything `bindPi` needs. */
export interface PiKit {
  buildSessionContext: typeof Pi.buildSessionContext;
  buildSessionProjection: typeof Pi.buildSessionProjection;
  CONFIG_DIR_NAME: typeof Pi.CONFIG_DIR_NAME;
  calculateContextTokens: typeof Pi.calculateContextTokens;
  calculateCost: typeof PiAi.calculateCost;
  collectEntriesForBranchSummary: typeof Pi.collectEntriesForBranchSummary;
  convertToLlm: typeof Pi.convertToLlm;
  createPiSettings: (
    ...args: Parameters<typeof Pi.SettingsManager.create>
  ) => Pick<
    Pi.SettingsManager,
    | "getCacheWarmingMode"
    | "getCompactionSettings"
    | "getCompactionReserveTokens"
    | "getSettings"
  >;
  estimateTokens: typeof Pi.estimateTokens;
  /** pi's own idle cache-warming decision for a prompt (pi-ai). */
  evaluateCacheWarming: typeof PiAi.evaluateCacheWarming;
  getAgentDir: typeof Pi.getAgentDir;
  /** Lifetime of the prompt cache entry a request writes (pi-ai). */
  getPromptCacheTtlMs: typeof PiAi.getPromptCacheTtlMs;
  isCacheWarmingReplayable: typeof PiAi.isCacheWarmingReplayable;
  isContextOverflow: typeof PiAi.isContextOverflow;
  isRecoverableLength: typeof PiAi.isRecoverableLength;
  prepareBranchEntries: typeof Pi.prepareBranchEntries;
  sessionEntryToContextMessages: typeof Pi.sessionEntryToContextMessages;
  sessionHost: SessionHost;
  Type: typeof Typebox.Type;
}

export let buildSessionContext: PiKit["buildSessionContext"];
export let buildSessionProjection: PiKit["buildSessionProjection"];
export let CONFIG_DIR_NAME: PiKit["CONFIG_DIR_NAME"];
export let calculateContextTokens: PiKit["calculateContextTokens"];
export let calculateCost: PiKit["calculateCost"];
export let collectEntriesForBranchSummary: PiKit["collectEntriesForBranchSummary"];
export let convertToLlm: PiKit["convertToLlm"];
export let createPiSettings: PiKit["createPiSettings"];
export let estimateTokens: PiKit["estimateTokens"];
export let evaluateCacheWarming: PiKit["evaluateCacheWarming"];
export let getAgentDir: PiKit["getAgentDir"];
export let getPromptCacheTtlMs: PiKit["getPromptCacheTtlMs"];
export let isCacheWarmingReplayable: PiKit["isCacheWarmingReplayable"];
export let isContextOverflow: PiKit["isContextOverflow"];
export let isRecoverableLength: PiKit["isRecoverableLength"];
export let prepareBranchEntries: PiKit["prepareBranchEntries"];
export let sessionEntryToContextMessages: PiKit["sessionEntryToContextMessages"];
export let sessionHost: PiKit["sessionHost"];
export let Type: PiKit["Type"];

/** Set every binding. Call it before anything of core.ts or token-estimate.ts runs. */
export function bindPi(kit: PiKit): void {
  ({
    buildSessionContext,
    buildSessionProjection,
    CONFIG_DIR_NAME,
    calculateContextTokens,
    calculateCost,
    collectEntriesForBranchSummary,
    convertToLlm,
    createPiSettings,
    estimateTokens,
    evaluateCacheWarming,
    getAgentDir,
    getPromptCacheTtlMs,
    isCacheWarmingReplayable,
    isContextOverflow,
    isRecoverableLength,
    prepareBranchEntries,
    sessionEntryToContextMessages,
    sessionHost,
    Type,
  } = kit);
}
