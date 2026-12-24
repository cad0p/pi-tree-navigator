/** Hands pi's own functions to the core (pi-kit.ts). Import it for its effect. */
import {
  calculateCost,
  isContextOverflow,
  isRecoverableLength,
} from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  buildSessionProjection,
  type CacheWarmingMode,
  CONFIG_DIR_NAME,
  calculateContextTokens,
  collectEntriesForBranchSummary,
  convertToLlm,
  estimateTokens,
  getAgentDir,
  prepareBranchEntries,
  SettingsManager,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bindPi } from "./pi-kit.ts";
import { piSessionHost } from "./pi-session.ts";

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
  resolveCacheWarmingMode,
  sessionEntryToContextMessages,
  sessionHost: piSessionHost,
  Type,
});
