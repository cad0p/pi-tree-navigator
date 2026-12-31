/** Hands pi's own functions to the core (pi-kit.ts). Import it for its effect. */
import {
  calculateCost,
  evaluateCacheWarming,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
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
  estimateTokens,
  getAgentDir,
  prepareBranchEntries,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bindPi } from "./pi-kit.ts";
import { piSessionHost } from "./pi-session.ts";

bindPi({
  buildSessionContext,
  buildSessionProjection,
  CONFIG_DIR_NAME,
  calculateContextTokens,
  calculateCost,
  collectEntriesForBranchSummary,
  convertToLlm,
  createPiSettings: (...args) => SettingsManager.create(...args),
  piSettingsFrom: (settings) => SettingsManager.inMemory(settings),
  estimateTokens,
  getAgentDir,
  evaluateCacheWarming,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  isContextOverflow,
  isRecoverableLength,
  prepareBranchEntries,
  sessionHost: piSessionHost,
  Type,
});
