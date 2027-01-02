/**
 * The prompt cache a plugin keeps warm over a restart, as this chat's folder
 * tells it.
 *
 * Pi Roam's own warming lives in the memory of a chat's worker and dies with it;
 * pc-cache-warming (a piercloud plugin) sends the refreshes itself instead and
 * records when one was last answered from the cache: `cache/pc-cache-warming/
 * touch-<conversation>.json`, a 0600 file in the chat's own worker folder, out
 * of every backup (that folder is named `cache`, which Pi Roam's backup and
 * dump leave out).
 *
 * WHY A FILE, and not a signal between the two plugins: the fact has to cross a
 * restart, and it is the wake of a *later* process that needs it, so no bus of
 * one process can carry it. Both plugins already keep their state in this
 * folder, and the write costs no request.
 *
 * The record outlives the plugin's own kept request on purpose: the warming drops
 * that request at pi's limits, which fall a minute before the idle rewind is due,
 * and the last touch before the drop is exactly what the rewind has to read. A
 * refresh that found the entry cold, or was refused, is no touch: nothing is
 * written for it. A stale record is harmless, because its age is what is read.
 *
 * What is read is somebody else's file, so every field is checked and a record
 * that cannot be believed is no touch at all: the rule from before counts then.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The longest a prompt cache entry lives: an hour, pi's long retention. */
const MAX_TTL_MS = 60 * 60_000;
/** A moment this far ahead is not one this machine wrote. */
const FUTURE_MS = 60_000;
/** A record is a few dozen bytes; a file this large is not one, and is never read. */
const MAX_BYTES = 4_096;

/** What the warming records of one conversation. */
export interface CacheTouch {
  /** When a request of it was last answered from the cache (ms). */
  readonly at: number;
  /** How long that entry lives (ms), as the warming computed it. */
  readonly ttlMs: number;
  /** The provider the entry belongs to, as Pi Roam names it. */
  readonly provider: string;
  /** And the model. Another model's entry is not this chat's. */
  readonly model: string;
}

/** Where the warming of `dir` (a chat's worker folder) records conversation `id`'s last touch. */
export function touchPath(dir: string, id: number): string {
  return join(dir, "cache", "pc-cache-warming", `touch-${id}.json`);
}

/**
 * The last touch of conversation `id`; undefined when the app keeps no warming,
 * or when what is there cannot be believed: an unknown fact never reads as cold.
 */
export function cacheTouch(
  dir: string | undefined,
  id: number,
  now = Date.now(),
): CacheTouch | undefined {
  if (dir === undefined) return undefined;
  try {
    const path = touchPath(dir, id);
    if (statSync(path).size > MAX_BYTES) return undefined;
    const record = JSON.parse(readFileSync(path, "utf8")) as {
      v?: unknown;
      at?: unknown;
      ttlMs?: unknown;
      provider?: unknown;
      model?: unknown;
    };
    if (record.v !== 1) return undefined;
    const { at, ttlMs, provider, model } = record;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0)
      return undefined;
    if (at > now + FUTURE_MS) return undefined;
    if (
      typeof ttlMs !== "number" ||
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0 ||
      ttlMs > MAX_TTL_MS
    ) {
      return undefined;
    }
    if (typeof provider !== "string" || provider === "") return undefined;
    if (typeof model !== "string" || model === "") return undefined;
    return { at, ttlMs, provider, model };
  } catch {
    return undefined;
  }
}
