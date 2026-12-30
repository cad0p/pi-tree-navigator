/**
 * tree-navigator.json — two-layer config loader for the navigate-tree
 * extension.
 *
 * Pure parse/merge functions plus a thin loader with an injectable
 * `readFile`. No pi runtime imports: the caller computes `projectPath` from
 * `CONFIG_DIR_NAME` (so `.pi` stays rebrandable and `PI_CODING_AGENT_DIR`
 * stays honored), and the loader stays unit-testable without a session.
 *
 * Layers, in application order:
 *   - global:  join(agentDir, "tree-navigator.json")
 *   - project: join(cwd, CONFIG_DIR_NAME, "tree-navigator.json"), read only
 *     when the project is trusted (untrusted → ignored silently).
 *
 * Fields (each parsed and merged independently):
 *   - `rewindHintReserveTokens` (issues #44/#84): opt-in context-pressure
 *     hint, fired when the tokens left in the window drop to the reserve,
 *     or a disable sentinel. Replaces `rewindHintAtPercent` (removed in
 *     0.3.0): a present legacy key only warns and is otherwise ignored.
 *   - `anchorStartAfterTurns` (issues #55/#116): turn bound for the
 *     automatic `anchor:start` write. Non-optional — an absent key still
 *     fires. `0` (the default since #116) anchors the first user prompt,
 *     before the first assistant reply.
 *   - `maxAnchors` (issue #141): cap on the `anchor:` labels on the active
 *     branch. `anchor` and a `rewind` that would exceed it are refused, so
 *     the stack of branch summaries a rewind keeps stays bounded. Default 10.
 *   - `modelOverrides` (issue #86): per-model `rewindHintReserveTokens`,
 *     keyed by `provider/modelId`, mirroring pi's
 *     `compaction.modelOverrides`. Layers merge per key (project entry over
 *     global entry), then a matching entry beats the base value — so a
 *     global model entry beats a project-wide base, as in pi. Entry values
 *     follow the base field's rules; an invalid entry disables the hint for
 *     that model. A non-object `modelOverrides` or entry warns and is
 *     ignored; an entry without `rewindHintReserveTokens` is ignored.
 *     Aliased providers (#151) resolve the base provider's key when the
 *     exact key has no entry (see `resolveRewindHintReserve`).
 *   - `idleRewindAfterBackgroundWait` (issue #153): after `maxBackgroundWait`
 *     idle, whatever runs in the background, ask the agent to rewind while
 *     the prompt cache is still warm. `"ui"` (default; `true` is an alias) fires
 *     only in sessions with a UI, `"always"` also in RPC / SDK sessions,
 *     `false` / `null` / `"off"` / `"disabled"` never.
 *
 * Failure semantics (issues #44/#55; authoritative):
 *   - File-level problems (non-ENOENT read failure, invalid JSON, non-object
 *     root) make that layer contribute nothing — every field falls through
 *     to the OTHER layer, which still applies.
 *   - HINT field-level problems (`rewindHintReserveTokens` present but unusable)
 *     disable the hint for the session with NO cross-layer fallback: the
 *     user touched the field, so firing at the other layer's threshold would
 *     be an unintended rewind.
 *   - START-ANCHOR field-level problems (`anchorStartAfterTurns` present but
 *     unusable) warn and fall through to the other layer's valid value, else
 *     the default: a touched-but-invalid value must not disable a
 *     non-optional feature, and any unintended turn index only places a
 *     benign label.
 *   - MAX-ANCHORS field-level problems (`maxAnchors` present but unusable)
 *     fall through like the start anchor: the cap is non-optional, and a
 *     fallback value only changes when the model is told to rewind earlier.
 *   - IDLE-REWIND field-level problems (`idleRewindAfterBackgroundWait`
 *     present but unusable) turn it off for the session with no cross-layer
 *     fallback, like the hint: the feature starts a turn on its own, so a
 *     value the user touched but got wrong must not start one.
 *   - `modelOverrides` problems (#86) are scoped to the entry: an invalid
 *     entry value disables the hint for that model only (no fallback to the
 *     base, same reasoning as the base field); shape problems warn and drop
 *     the entry or the whole object, leaving the base value in force.
 *   - A missing file is the normal "not configured" state → silent. Warning
 *     on it would toast every session of every user without a config.
 *
 * Each invalid field emits its own warning, scoped to that field. These
 * helpers do not import pi or log: warnings are returned as strings so
 * `index.ts` can route them through `ctx.ui.notify` (gated on `hasUI`).
 */

import { readFile as fsReadFile } from "node:fs/promises";
import { join } from "node:path";

export const TREE_NAVIGATOR_CONFIG_FILENAME = "tree-navigator.json";
export const REWIND_HINT_MIN_RESERVE = 1_000;
export const REWIND_HINT_MAX_RESERVE = 1_000_000;
export const START_ANCHOR_MIN_TURNS = 0;
export const START_ANCHOR_MAX_TURNS = 50;
/**
 * Effective turn bound when `anchorStartAfterTurns` is absent everywhere
 * (or invalid in every layer that touched it). Unlike the hint, the start
 * anchor is non-optional: a missing config file still fires at this default.
 * `0` (#116): the label lands on the first user prompt, so the guaranteed
 * fallback rewind target costs only the base load (system prompt + first
 * message) — the turns after it are what small-window sessions need room for.
 */
export const START_ANCHOR_DEFAULT_TURNS = 0;
/**
 * `maxAnchors` bounds (#141). The floor is 2: the automatic `start` takes
 * one slot, and a rewind to it needs a second for its `newLabel`.
 */
export const MAX_ANCHORS_MIN = 2;
export const MAX_ANCHORS_MAX = 1_000;
/** Effective cap when `maxAnchors` is absent (or invalid) everywhere. */
export const MAX_ANCHORS_DEFAULT = 10;

/**
 * `idleRewindAfterBackgroundWait` (#153): when the idle rewind may fire.
 * `"ui"` only with a UI, `"always"` also in RPC / SDK sessions, `"off"`
 * never.
 */
export type IdleRewindMode = "ui" | "always" | "off";

/** Default idle-rewind mode (#153): sessions with a UI only. */
export const IDLE_REWIND_DEFAULT_MODE: IdleRewindMode = "ui";

/**
 * Per-field parse outcome for `rewindHintReserveTokens`.
 *
 *   - `absent`:   no key — contributes nothing (falls through).
 *   - `disabled`: explicit sentinel — wins the merge.
 *   - `ok`:       valid reserve — wins the merge.
 *   - `invalid`:  key present, value unusable — wins the merge (disables
 *                 the session; no cross-layer fallback).
 */
export type HintField =
  | { kind: "absent" }
  | { kind: "disabled" }
  | { kind: "ok"; value: number }
  | { kind: "invalid" };

/**
 * Per-field parse outcome for `anchorStartAfterTurns`.
 *
 *   - `absent`:   no key — contributes nothing (falls through to the other
 *                 layer, then the default).
 *   - `ok`:       valid turn bound — wins the merge.
 *   - `invalid`:  key present, value unusable — falls through to the other
 *                 layer's valid value, else the default (see merge/resolve).
 */
export type StartAnchorField = IntField;

/**
 * Per-field parse outcome for a non-optional integer field
 * (`anchorStartAfterTurns`, `maxAnchors`): `invalid` falls through to the
 * other layer's valid value, else the default.
 */
export type IntField =
  | { kind: "absent" }
  | { kind: "ok"; value: number }
  | { kind: "invalid" };

/**
 * Per-field parse outcome for `idleRewindAfterBackgroundWait` (#153). Merged
 * like the hint: any present value wins; `invalid` turns the feature off.
 */
export type IdleRewindField =
  | { kind: "absent" }
  | { kind: "ok"; value: IdleRewindMode }
  | { kind: "invalid" };

/** One config layer's parsed fields (file-level failures are all-absent). */
export interface ParsedLayer {
  hint: HintField;
  startAnchor: StartAnchorField;
  /** `maxAnchors` (#141), merged like `startAnchor`. */
  maxAnchors: IntField;
  /** `idleRewindAfterBackgroundWait` (#153), merged like `hint`. */
  idleRewind: IdleRewindField;
  /**
   * Per-model hint fields (#86), keyed by exact `provider/modelId`. Only
   * entries that set `rewindHintReserveTokens` (any non-absent outcome)
   * are present.
   */
  modelHints: Map<string, HintField>;
  /** Shape problems for the loader to warn about (each is ignored). */
  modelOverridesProblems: ModelOverridesProblems;
}

/**
 * Root parse result. A non-object root (null, array, primitive) is a
 * file-level failure so the other layer can still apply every field.
 */
export type ParsedRoot =
  | { kind: "unusable" }
  | { kind: "fields"; layer: ParsedLayer };

/** Case-insensitive string sentinels that explicitly disable the hint. */
const DISABLE_SENTINELS = new Set(["off", "disabled"]);

function parseHintReserve(n: number): HintField {
  return Number.isInteger(n) &&
    n >= REWIND_HINT_MIN_RESERVE &&
    n <= REWIND_HINT_MAX_RESERVE
    ? { kind: "ok", value: n }
    : { kind: "invalid" };
}

function parseIntInRange(n: number, min: number, max: number): IntField {
  return Number.isInteger(n) && n >= min && n <= max
    ? { kind: "ok", value: n }
    : { kind: "invalid" };
}

/** `modelOverrides` shape problems; each one warns and is ignored. */
export interface ModelOverridesProblems {
  notObject: boolean;
  nonObjectEntries: string[];
}

function noModelOverridesProblems(): ModelOverridesProblems {
  return { notObject: false, nonObjectEntries: [] };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseModelOverrides(
  record: Record<string, unknown>,
): Pick<ParsedLayer, "modelHints" | "modelOverridesProblems"> {
  const modelHints = new Map<string, HintField>();
  const problems = noModelOverridesProblems();
  if (!("modelOverrides" in record)) {
    return { modelHints, modelOverridesProblems: problems };
  }
  const overrides = record.modelOverrides;
  if (!isPlainObject(overrides)) {
    problems.notObject = true;
    return { modelHints, modelOverridesProblems: problems };
  }
  for (const [key, entry] of Object.entries(overrides)) {
    if (!isPlainObject(entry)) {
      problems.nonObjectEntries.push(key);
      continue;
    }
    const hint = parseHintField(entry);
    if (hint.kind !== "absent") modelHints.set(key, hint);
  }
  return { modelHints, modelOverridesProblems: problems };
}

function parseHintField(record: Record<string, unknown>): HintField {
  if (!("rewindHintReserveTokens" in record)) return { kind: "absent" };
  const value = record.rewindHintReserveTokens;
  if (value === null || value === false) return { kind: "disabled" };
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (DISABLE_SENTINELS.has(trimmed.toLowerCase())) {
      return { kind: "disabled" };
    }
    // Digits only: decimals, signs, exponents, and empty strings reject.
    return /^\d+$/.test(trimmed)
      ? parseHintReserve(Number(trimmed))
      : { kind: "invalid" };
  }
  if (typeof value === "number") return parseHintReserve(value);
  return { kind: "invalid" };
}

function parseIntField(
  record: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): IntField {
  if (!(key in record)) return { kind: "absent" };
  const value = record[key];
  if (typeof value === "string") {
    const trimmed = value.trim();
    // Digits only, mirroring the hint's string tolerance. There are no
    // disable sentinels for these fields (non-optional), so null/false fall
    // through to `invalid` below.
    return /^\d+$/.test(trimmed)
      ? parseIntInRange(Number(trimmed), min, max)
      : { kind: "invalid" };
  }
  if (typeof value === "number") return parseIntInRange(value, min, max);
  return { kind: "invalid" };
}

function parseIdleRewindField(
  record: Record<string, unknown>,
): IdleRewindField {
  if (!("idleRewindAfterBackgroundWait" in record)) return { kind: "absent" };
  const value = record.idleRewindAfterBackgroundWait;
  if (value === true) return { kind: "ok", value: "ui" };
  if (value === false || value === null) return { kind: "ok", value: "off" };
  if (typeof value !== "string") return { kind: "invalid" };
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "ui" || trimmed === "always") {
    return { kind: "ok", value: trimmed };
  }
  if (DISABLE_SENTINELS.has(trimmed)) return { kind: "ok", value: "off" };
  return { kind: "invalid" };
}

/**
 * Parse one already-JSON.parsed config root. A non-object root (null, array,
 * primitive) is `unusable` — a file-level failure so the other layer can
 * still apply. Fields are parsed independently: an invalid hint does not
 * affect the start anchor, and vice versa.
 */
export function parseTreeNavigatorConfig(raw: unknown): ParsedRoot {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { kind: "unusable" };
  }
  const record = raw as Record<string, unknown>;
  return {
    kind: "fields",
    layer: {
      hint: parseHintField(record),
      startAnchor: parseIntField(
        record,
        "anchorStartAfterTurns",
        START_ANCHOR_MIN_TURNS,
        START_ANCHOR_MAX_TURNS,
      ),
      maxAnchors: parseIntField(
        record,
        "maxAnchors",
        MAX_ANCHORS_MIN,
        MAX_ANCHORS_MAX,
      ),
      idleRewind: parseIdleRewindField(record),
      ...parseModelOverrides(record),
    },
  };
}

/**
 * Merge a single field. For the hint, `absent` is the only value that falls
 * through: a project layer that is absent (or file-level unusable, which
 * leaves every field absent) contributes nothing, while `ok`, `disabled`,
 * and field-level `invalid` all win — a present project key is the user's
 * explicit intent for this project.
 */
function mergeHintField(
  globalField: HintField,
  projectField: HintField,
): HintField {
  return projectField.kind === "absent" ? globalField : projectField;
}

/**
 * Merge a non-optional integer field (start anchor, max anchors). `absent`
 * falls through; `invalid` falls through only to a VALID other layer
 * (warning + fall through per issue #55) — otherwise it stays invalid and
 * the resolver applies the default.
 */
function mergeIntField(
  globalField: IntField,
  projectField: IntField,
): IntField {
  if (projectField.kind === "ok") return projectField;
  if (projectField.kind === "invalid") {
    return globalField.kind === "ok" ? globalField : projectField;
  }
  return globalField;
}

/**
 * Merge the two layers field by field. File-level failures arrive as
 * all-absent layers (loadLayer maps them that way), so each field's
 * documented precedence applies independently.
 */
export function mergeTreeNavigatorConfig(
  globalLayer: ParsedLayer,
  projectLayer: ParsedLayer,
): ParsedLayer {
  return {
    hint: mergeHintField(globalLayer.hint, projectLayer.hint),
    startAnchor: mergeIntField(
      globalLayer.startAnchor,
      projectLayer.startAnchor,
    ),
    maxAnchors: mergeIntField(globalLayer.maxAnchors, projectLayer.maxAnchors),
    // Like the hint: a present project value wins, `invalid` included.
    idleRewind:
      projectLayer.idleRewind.kind === "absent"
        ? globalLayer.idleRewind
        : projectLayer.idleRewind,
    // Per key, like the base hint field: a project entry wins.
    modelHints: new Map([
      ...globalLayer.modelHints,
      ...projectLayer.modelHints,
    ]),
    modelOverridesProblems: noModelOverridesProblems(),
  };
}

/** Effective hint reserve: a number, or `null` (off). */
function hintReserve(field: HintField): number | null {
  return field.kind === "ok" ? field.value : null;
}

/**
 * The reserve for `modelKey` (`provider/modelId`, #86): a matching
 * `modelOverrides` entry wins (including `null` from a sentinel or an
 * invalid entry), else the base `rewindHintReserveTokens`.
 *
 * Aliased providers (#151): pi-fallback-provider serves an extra account
 * under an alias provider id — `opencode-go-2` for `opencode-go` — and its
 * models report the alias as their provider, so `aliasProviders` (its
 * published alias → base map) lets one entry keyed by the base provider
 * cover every alias. The exact key always wins: the base key is only tried
 * when the exact key has no entry and the provider is an alias.
 */
export function resolveRewindHintReserve(
  config: {
    rewindHintReserveTokens: number | null;
    rewindHintModelReserveTokens: ReadonlyMap<string, number | null>;
  },
  modelKey: string | undefined,
  aliasProviders?: ReadonlyMap<string, string>,
): number | null {
  const byModel = config.rewindHintModelReserveTokens;
  if (modelKey === undefined) return config.rewindHintReserveTokens;
  if (byModel.has(modelKey)) return byModel.get(modelKey) ?? null;
  const baseKey =
    aliasProviders === undefined
      ? undefined
      : aliasBaseKey(modelKey, aliasProviders);
  if (baseKey !== undefined && byModel.has(baseKey)) {
    return byModel.get(baseKey) ?? null;
  }
  return config.rewindHintReserveTokens;
}

/**
 * `<base>/<modelId>` for a `provider/modelId` key whose provider is an
 * alias, or `undefined` when it is not one (or the key has no provider).
 * Exported for the reserve-order warning, which must know whether an alias
 * key's reserve came from its own entry or its base provider's (#151).
 */
export function aliasBaseKey(
  modelKey: string,
  aliasProviders: ReadonlyMap<string, string>,
): string | undefined {
  const slash = modelKey.indexOf("/");
  if (slash <= 0) return undefined;
  const base = aliasProviders.get(modelKey.slice(0, slash));
  return base === undefined
    ? undefined
    : `${base}/${modelKey.slice(slash + 1)}`;
}

type LayerName = "global" | "project";

/** A fresh empty layer per use: `modelHints` is a mutable Map. */
function absentLayer(): ParsedLayer {
  return {
    hint: { kind: "absent" },
    startAnchor: { kind: "absent" },
    maxAnchors: { kind: "absent" },
    idleRewind: { kind: "absent" },
    modelHints: new Map(),
    modelOverridesProblems: noModelOverridesProblems(),
  };
}

interface LayerLoadResult {
  layer: ParsedLayer;
  warnings: string[];
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

async function loadLayer(
  layer: LayerName,
  path: string,
  readFile: (path: string) => Promise<string>,
): Promise<LayerLoadResult> {
  const fileWarning = (message: string): LayerLoadResult => ({
    layer: absentLayer(),
    warnings: [message],
  });
  let text: string;
  try {
    text = await readFile(path);
  } catch (err) {
    if (isEnoent(err)) return { layer: absentLayer(), warnings: [] };
    return fileWarning(
      `navigate_tree: could not read ${layer} config at ${path} — that layer was ignored.`,
    );
  }
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return fileWarning(
      `navigate_tree: invalid JSON in ${layer} config at ${path} — that layer was ignored.`,
    );
  }
  const parsed = parseTreeNavigatorConfig(root);
  if (parsed.kind === "unusable") {
    return {
      layer: absentLayer(),
      warnings: [
        `navigate_tree: ${layer} config at ${path} must be a JSON object — that layer was ignored.`,
      ],
    };
  }
  const warnings: string[] = [];
  if ("rewindHintAtPercent" in (root as Record<string, unknown>)) {
    warnings.push(
      `navigate_tree: rewindHintAtPercent in ${layer} config at ${path} was removed in 0.3.0 and is ignored — use rewindHintReserveTokens (tokens left in the window when the hint fires, e.g. 50000).`,
    );
  }
  const hintExpectation = `expected integer ${REWIND_HINT_MIN_RESERVE}-${REWIND_HINT_MAX_RESERVE} or a disable sentinel (null, false, "off", "disabled")`;
  if (parsed.layer.hint.kind === "invalid") {
    warnings.push(
      `navigate_tree: invalid rewindHintReserveTokens in ${layer} config at ${path} — ${hintExpectation}; rewind hint disabled for this session.`,
    );
  }
  if (parsed.layer.modelOverridesProblems.notObject) {
    warnings.push(
      `navigate_tree: modelOverrides in ${layer} config at ${path} must be an object keyed by "provider/modelId" — ignored.`,
    );
  }
  for (const key of parsed.layer.modelOverridesProblems.nonObjectEntries) {
    warnings.push(
      `navigate_tree: modelOverrides[${JSON.stringify(key)}] in ${layer} config at ${path} must be an object — ignored.`,
    );
  }
  for (const [key, field] of parsed.layer.modelHints) {
    if (field.kind !== "invalid") continue;
    warnings.push(
      `navigate_tree: invalid modelOverrides[${JSON.stringify(key)}].rewindHintReserveTokens in ${layer} config at ${path} — ${hintExpectation}; rewind hint disabled for that model.`,
    );
  }
  if (parsed.layer.startAnchor.kind === "invalid") {
    warnings.push(
      `navigate_tree: invalid anchorStartAfterTurns in ${layer} config at ${path} — expected integer ${START_ANCHOR_MIN_TURNS}-${START_ANCHOR_MAX_TURNS}; falling back to the other layer's valid value, else the default ${START_ANCHOR_DEFAULT_TURNS}.`,
    );
  }
  if (parsed.layer.maxAnchors.kind === "invalid") {
    warnings.push(
      `navigate_tree: invalid maxAnchors in ${layer} config at ${path} — expected integer ${MAX_ANCHORS_MIN}-${MAX_ANCHORS_MAX}; falling back to the other layer's valid value, else the default ${MAX_ANCHORS_DEFAULT}.`,
    );
  }
  if (parsed.layer.idleRewind.kind === "invalid") {
    warnings.push(
      `navigate_tree: invalid idleRewindAfterBackgroundWait in ${layer} config at ${path} — expected "ui" (or true), "always", or "off" (or false); idle rewind disabled for this session.`,
    );
  }
  return { layer: parsed.layer, warnings };
}

/**
 * Load and merge both config layers.
 *
 * `projectPath` is passed in rather than derived from `cwd` so this module
 * needs no `CONFIG_DIR_NAME` import (the no-pi-imports constraint; the
 * caller computes `join(cwd, CONFIG_DIR_NAME, TREE_NAVIGATOR_CONFIG_FILENAME)`).
 * Warnings are ordered global-then-project; each invalid field contributes
 * its own scoped warning.
 */
export async function loadTreeNavigatorConfig(opts: {
  agentDir: string;
  projectPath: string;
  projectTrusted: boolean;
  /** The project file's text, where the host has read it: `projectPath` is then only named, never opened. */
  projectText?: string;
  readFile?: (path: string) => Promise<string>;
}): Promise<{
  config: {
    rewindHintReserveTokens: number | null;
    rewindHintModelReserveTokens: Map<string, number | null>;
    anchorStartAfterTurns: number;
    maxAnchors: number;
    idleRewindAfterBackgroundWait: IdleRewindMode;
  };
  warnings: string[];
}> {
  const readFile =
    opts.readFile ?? ((path: string) => fsReadFile(path, "utf8"));

  const warnings: string[] = [];
  const globalResult = await loadLayer(
    "global",
    join(opts.agentDir, TREE_NAVIGATOR_CONFIG_FILENAME),
    readFile,
  );
  warnings.push(...globalResult.warnings);

  let projectLayer: ParsedLayer = absentLayer();
  if (opts.projectTrusted) {
    const projectResult = await loadLayer(
      "project",
      opts.projectPath,
      async (path) => opts.projectText ?? (await readFile(path)),
    );
    warnings.push(...projectResult.warnings);
    projectLayer = projectResult.layer;
  }

  const effective = mergeTreeNavigatorConfig(globalResult.layer, projectLayer);
  return {
    config: {
      rewindHintReserveTokens: hintReserve(effective.hint),
      rewindHintModelReserveTokens: new Map(
        [...effective.modelHints].map(([key, field]) => [
          key,
          hintReserve(field),
        ]),
      ),
      anchorStartAfterTurns:
        effective.startAnchor.kind === "ok"
          ? effective.startAnchor.value
          : START_ANCHOR_DEFAULT_TURNS,
      maxAnchors:
        effective.maxAnchors.kind === "ok"
          ? effective.maxAnchors.value
          : MAX_ANCHORS_DEFAULT,
      idleRewindAfterBackgroundWait:
        effective.idleRewind.kind === "ok"
          ? effective.idleRewind.value
          : effective.idleRewind.kind === "invalid"
            ? "off"
            : IDLE_REWIND_DEFAULT_MODE,
    },
    warnings,
  };
}
