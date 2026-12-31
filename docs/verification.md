# Verification — CI gates, independent review, offline gates, live proof

This is the verification checklist `/impl` looks for: what CI proves on every PR, how independent review works in this repo, the offline gates every change runs, and what must be proven live for which change type. It composes the repo's authoritative sources — `.github/workflows/*`, README “Development” and “Live summary verification”, `scripts/` — into one file. If a needed signal is missing here, that is a docs gap: add it in the same PR that needed it.

## 1. How to use this file

1. Identify your change type in §5 and note its live-proof row.
2. Run the offline gates (§4) locally in your worktree.
3. Push and confirm CI is green (§2) on the exact head SHA.
4. Get independent review (§3) — verdicts recorded on that SHA, fresh instances for fixes.
5. Prove live (§5) whenever the change type has a live surface — real output, never a substitute.
6. Close out (§6): evidence in the PR body, kanban + vault updated, PR left **draft** (merge is the owner's call).

## 2. CI gates

PR checks (`.github/workflows/ci.yml`, `validate-package-version.yml`, `validate-release-pr.yml`):

| Check | What it proves |
|---|---|
| `test (ubuntu-latest)` | Matrix job: `biome check extensions/` (lint), `tsc --noEmit` (typecheck), `node --test extensions/**/*.test.ts` (full suite). Node 24 + pnpm 11, `pnpm install --frozen-lockfile`. Ubuntu-only since #57 — the package is platform-neutral (no native deps, no `process.platform` branches) and local development is macOS, so every local gate already covers that OS. |
| `validate` (Validate Package Version) | `cad0p/semver-calver-release/validate-package-version` — feature PRs must **not** bump `package.json` version; release PRs (`release/from-v*`) own it. |
| `validate` (Validate Release PR) | `cad0p/semver-calver-release/validate-release-pr` — release-PR shape only; green/skip on ordinary PRs. |

How to read checks:

```bash
gh pr checks <pr>            # one line per check: pass / fail / pending / skipping
gh pr checks <pr> --watch    # wait until all checks settle
gh run view <run-id> --log   # full log when something is red
```

Anything other than a pass (or a legitimate path-gated skip) is a blocker: fix on the branch and re-verify — a review verdict applies to the commit it reviewed, so a new push needs a fresh pass (§3).

**Not a PR gate:** `Pi Upstream Probe` (`.github/workflows/pi-upstream-probe.yml`) runs on a daily schedule / `workflow_dispatch` only. It daily-probes upstream `@earendil-works/pi-coding-agent` for the remaining reflection points the extension depends on (`AgentSession.prototype.prompt`, `agent.state.messages`, `AgentSession._extensionRunner` for the #79 `session_tree` emit) and the #80 turn-boundary ordering (the loop awaits `finishTurn` / the `turn_end` dispatch before draining steering messages); on failure it files an alarm per `scripts/alarm-body.md`. It also asserts the extension's **runtime import surface**: every runtime named import in the extension source files (excluding `*.test.ts`) from `@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, and `typebox` must exist on the package entry resolved under `PROBE_NODE_MODULES` (or, when that is unset, the repo's own `node_modules`) — so a removed export (e.g. pi 1.0.0 dropping `estimateContextTokens`) fails the probe instead of surfacing as a runtime error. Run `node scripts/pi-upstream-probe.mjs` locally when touching the reflection bootstrap or bumping the peer floor — a red probe is a real signal about upstream drift, not a PR blocker by itself.

## 3. Independent review protocol

Every change gets an independent verdict from an agent that did **not** author it (orchestrator spawns the reviewer; implementation subagents never review their own work):

1. **Functional/correctness review** — does it do what the issue/plan says; are the tests real and meaningful; boundaries and failure paths.
2. **Adversarial lens** — break it: mutation-test byte-exact string pins (reorder, single-char drift, added/removed period, changed length must fail), probe off-by-one ranges, invalid/absent config layers, `null`/`undefined` API returns, throw paths, tool-inactive gating, and copy drift against the issue's pinned strings.
3. **Pi-api lens** — for code touching pi APIs: signatures typecheck against the locked `@earendil-works/*` devDependency **and** the semantics hold on the host runtime version (the repo is a pi extension; local types can lag the host `pi`). Check `dist` sources, not just `.d.ts`.

Rules:

- Findings must be **reproduced** before reporting: a failing command, a mutated test, a quoted line, or a reverted-fix test.
- Each reviewer records its own findings + verdict (e.g. `functional: FINDINGS @ <sha>`, `adversarial: CLEAN @ <sha>`) and the PR records all verdicts against the same SHA.
- Any commit pushed after a verdict needs a fresh verify pass by every lens whose scope it touched, seeded with that lens's findings.
- Triage every finding: fix-now / defer (with a tracked issue + vault note) / decline (with rationale). Blockers and majors are never deferred.
- Trust but verify: an agent's summary is intent, not outcome — the orchestrator reads the actual diff before reporting work as done.

## 4. Offline gates

Run in the worktree (all must be green before push):

```bash
pnpm install --frozen-lockfile
pnpm test            # node --test extensions/**/*.test.ts (offline; DI stubs, no LLM calls)
pnpm run lint        # biome check extensions/
pnpm run typecheck   # tsc --noEmit
node scripts/pi-upstream-probe.mjs   # extra: reflection-surface probe (not a CI gate)
```

Notes:

- Node ≥22.19 is required (pi 0.87+; native TS type-stripping for `node --test` on `.ts`). CI uses Node 24.
- The suite is fully offline: the in-band summary turn is simulated by appending an assistant message and firing the `turn_end` handlers.
- Scope discipline: a feature PR must not edit `CHANGELOG.md` or the `package.json` version (release policy); release PRs own them.

## 5. Live proof per change type

Live proof means running the real flow against the real surface and capturing the authoritative signal — a green CI check is not live proof. Record the evidence (commands, output, session JSONL path, run URL) in the PR.

**Model/provider rule (all rows).** Prefer running the host `pi` without `--model`/`--provider` (it resolves `settings.json` defaults — the model the user actually runs). Two traps: (1) pi does **not** read `PI_MODEL`/`PI_PROVIDER`/`PI_REASONING_LEVEL` for model selection — it only sets them for spawned bash children (`dist/core/tools/bash.js`); (2) `--no-extensions` disables provider extension aliases (e.g. `opencode-go-2` in this fleet), so headless resolution can silently fall back to an arbitrary model. Where the session's provider is an extension alias, **load the alias extension alongside the subject** (`-e <alias-ext> -e <subject-ext>`) so the real account resolves; otherwise pin only the **base** provider id + the session's model slug (`--provider <base> --model <$PI_MODEL>`), never a different provider/model, and **assert from the run's session JSONL (assistant entry `provider`/`model`) that the intended model actually served the run**. Check readiness with `pi auth check --provider <p> --model <m>` (refreshes OAuth credentials — not a quota check; quota surfaces as a runtime 429). Pins rot (quota, rotation, renames). To keep an installed copy of this extension from registering `navigate_tree` a second time, run `--no-extensions -e <subject-ext>`; with `--no-extensions`, also re-add (`-e`) any local extension the provider needs. Example: on an Anthropic subscription, requests fail with `400 "Third-party apps now draw from your extra usage…"` unless the extension that shapes the system prompt is loaded.

| Change type | Live proof |
|---|---|
| **Rewind flow (`rewind` execute, `tool_call` gate, summary-turn `turn_end` completion, `summary-prompt.ts`)** | README “Live summary verification”, all three checks, in an **interactive** session (tmux) with the extension under test loaded (`-e <worktree>/extensions/navigate-tree/index.ts`, plus the provider extension when the provider is one): gather real context, rewind to an anchor (the automatic `start` works), then from the session JSONL assert (1) *cache gate* — the summary turn's `cacheRead` ≈ the previous turn's context with a small `cacheWrite`; (2) *same-run continuation* — the `navigate-tree-rewind` message (`status: "done"`) is followed by an assistant turn with no user message in between, whose usage reflects the rewound context (capture the TUI footer before/after with `tmux capture-pane -p -J`: it must drop without a new prompt — a drop that waits for the next user prompt is a regression); (3) *quality smoke* — `node scripts/summary-quality-check.mjs <jsonl>` passes and the summary is scope-clean. Since #90 also assert: (4) *instruction channel* — the rewind's tool result is the byte-exact accepted text and a `navigate-tree-summary-request` `custom_message` follows it (`[navigate_tree]` + r5d); (5) *re-send* — after a failed attempt (provoke one with a `summaryFocus` that invites a tool call, or a long segment that invites truncation), the attempt's assistant and tool results get `context_edit` `null` and the retry's `cacheRead` is ≥ 95% of the previous request's input; (6) *final failure* — three failures end with the cause-specific `Summarization failed: …` text on the tool result, a `navigate-tree-rewind-outcome` entry and nothing collapsed; (7) *done* — the summary turn carries `branch:<newLabel>` and the continuation runs in the same run; (8) *TUI* — tmux captures of the summarizing row, a blocked-call row and the outcome row, and their interactivity (Ctrl+O, fullscreen click; evidence standard below). Since #169 assert (9) *late sibling*: a `codemode` script whose first nested call is the rewind and whose next nested call is another tool — the rewind's tool result is the byte-exact `Rewind cancelled: another tool call ran after the rewind. Nothing was collapsed. Re-issue the rewind, alone.` (as an error), that call's result is a real result (never `navigate_tree: blocked: …`), no `navigate-tree-summary-request` follows, a `navigate-tree-rewind-outcome` entry carries `reason: "another tool call ran after the rewind"`, and the run continues (an assistant turn with no user message in between). `node scripts/codemode-order-probe/run.mjs` measures the same matrix without a model. Always load the extension path under test, never the installed copy. |
| **Rewind-driven compaction (overflow detection, withholding, forced-rewind gate, final error, either-or with pi's compaction, reserve-ordering warning)** | Interactive session (tmux) with the extension under test, a project `.pi/tree-navigator.json` setting `rewindHintReserveTokens`, a project `.pi/settings.json` with `"compaction": { "enabled": false }`, and a small `contextWindow` override for the model in a scratch `models.json` (e.g. 100k), run under `codemode.mode: "only"` (required: under `only` the rewind is not a direct tool, so a forced rewind must land via a codemode script whose first nested call is `navigate_tree` `rewind`; a run under `on` does not prove this). Fixture: ~15 text files of 40–50 KB, then "read all of them in parallel". From the session JSONL assert: (1) *overflow* — a squeezed `length` reply, a silent overflow, or a provider context-length error (for the last, a model whose real window is exceeded, with a small `maxTokens` so input + `max_tokens` is not rejected first); (2) *withholding* — the failed reply gets `context_edit` `null` (not for a silent `stop`), the newest tool results get `context_edit` replacements with the byte-exact withheld notice, and a `navigate-tree-rewind` `custom_message` with `details.status: "forced"` and the byte-exact forced-rewind text follows, in the same run; (3) *gate* — the next assistant calls only `navigate_tree` `rewind` (under `only`: a `codemode` call whose script's first nested call is that rewind), or its other calls are blocked and hidden; (4) *landing* — the rewind flow's checks (summary request, `branch:<newLabel>`, `status: "done"` continuation with no user message in between) and the TUI footer drops; under `only` the landing rewind is issued from a codemode script (the JSONL shows that `codemode` call before the `navigate-tree-rewind` accepted result); (4b) *calibration* — the request right after the withholding (the summary turn) has real input (`input` + `cacheRead` + `cacheWrite` of its reply's usage) at or below `contextWindow − compaction.reserveTokens`, so the withholding fits by real usage, not only by the estimate; (4c) *output room* — the request that must produce the rewind call (or the summary) after the withholding is not starved: the assistant reply that directly follows the `status: "forced"` message carries a real `output` well above 0 (a `stopReason: "length"` with empty content and `output: 1` is the #107 regression), and pi's estimate for that request — the newest assistant `usage.totalTokens` the extension hands back through the `context_with_system` handler, plus pi's own char estimate for the messages after that assistant — is within a few percent of the request's real usage (`input` + `cacheRead` + `cacheWrite`), so the handed-back number is the post-withhold prefix, never a whole-context total (which pi's own tail estimate would double); and, since #107 round 3, that same pi-side estimate is at or below `contextWindow − compaction.reserveTokens`, so the clamp leaves `reserveTokens − 4096` of output rather than the single token the chars/4 plan used to promise; (5) *endings* — at least one `status: "failed"` message with the byte-exact final-error text (e.g. no anchor: `PI_NAVIGATE_TREE_START_ANCHOR=0` and an overflow on the first prompt → `no anchor to rewind to`; Esc during the forced rewind → `the forced rewind was aborted`), and the next tool call is not blocked; (6) *either-or* — with `compaction.enabled: true`, a crossing shows the TUI error and writes no hint message, a headless run stays silent; (7) *reserve ordering* — a hint reserve below pi's reserve shows the startup warning. *Scale:* the whole row runs at 1/10 in an isolated `PI_CODING_AGENT_DIR` — a scratch `models.json` (`modelOverrides` setting `contextWindow` 40000) plus `compaction.reserveTokens` 12000 in that dir's `settings.json` — same assertion, negligible cost, which is how #107 was proved. Replay acceptance: no run ends on a raw overflow error; every overflow is followed by a forced rewind that lands or a final error. Back up and restore any global `models.json` / `settings.json` you touch (prefer project files). |
| **`promptGuidelines` / `before_agent_start` mandate / tool description / config loader / custom messages (hint, refusal copy)** | Live session (`pi -e <worktree>/extensions/navigate-tree/index.ts`, or interactive TUI for rendering): confirm the exact rendered system prompt (pi-context-view or equivalent prompt dump; guidelines mid-prompt, mandate at the end) and the persisted session-JSONL entries (e.g. `custom_message` with the pinned `customType` + byte-exact copy; anchor/rewind/refusal result lines). `hasUI`-gated surfaces (`ui.notify` warnings, TUI-only copy) are unit-pinned when headless; **config-error warnings are proven live by the TUI warning** in a short tmux session, and any TUI-visible output the change ships gets an interactive check (evidence standard below). |
| **`session_tree` after a rewind / pi version bump** | `node scripts/pi-upstream-probe.mjs` green against the version in play + a manual anchor → rewind → list session on the host pi (`historyRewriteNotified: true`, also after a `/reload` with no typed message since). The probe green state includes the runtime import-surface check — every runtime named import in the extension source files (excluding `*.test.ts`) exists on the host packages (see §2). |
| **Docs only (README, this file)** | CI green on the head SHA; links/commands in the change actually exist (spot-check anything command-like). No live run required — state so explicitly in the PR. |

**TUI-only output (evidence standard).** Output that renders only in an interactive TUI (`ui.notify` warnings, custom-message rows, transcript lines) cannot be proven by a headless run — a headless run never reaches `hasUI`-gated surfaces, and a unit pin is not live proof. When the changeset ships such output and it is reachable on the current host version, trigger it in a short interactive session (tmux is fine) and capture the pane: `tmux capture-pane -p -J` (normalize trailing whitespace; `-J` joins soft-wrapped lines) showing presence + byte-exact copy against the builder/constant is sufficient. TUI content is text and styling is theme-driven, so a screenshot or attribute capture (`tmux capture-pane -e`) is needed only when layout, color, or truncation is itself the change subject. For deliberately unreachable defensive output — a path that cannot fire on the current host by construction — the unit pin plus an explicit unreachability statement in the PR is the evidence.

**TUI interactivity (#100).** Every TUI component a change ships gets an interactivity check, not only a render capture: expand and collapse with Ctrl+O, and with a mouse click in fullscreen mode (`tuiMode: fullscreen`); capture the pane before and after each. A component that is not collapsible must show no change and no breakage. For rewind-driven compaction: the forced-rewind message (pi's default custom-message box; check that the anchor-table columns stay aligned), the final-error row, the either-or error and the reserve-ordering warning, plus a regression capture of the summary-request row (its click gap is #100's).

Live-run hygiene: back up any global extension config you must modify (`~/.pi/agent/tree-navigator.json`, etc.) and restore/remove it afterwards; never leave test thresholds or credentials behind.

## 6. Closeout

- [ ] CI green on the exact PR head SHA (all checks listed in §2).
- [ ] Offline gates green locally on the head commit (§4).
- [ ] Independent verdict(s) recorded on the same SHA (§3); fix commits re-verified.
- [ ] Live proof for the change type captured with real output (§5) — or an explicit statement why it does not apply.
- [ ] Scope check: `git diff --name-only <base>...HEAD` matches the plan; no `CHANGELOG.md` / `package.json` version edits; no stray artifacts.
- [ ] PR body carries summary, verification evidence, release-note callouts (e.g. prompt-cache invalidation, behavior changes), and `Closes #N` lines.
- [ ] PR left **draft**; kanban + vault notes updated; worktree/branch kept until the owner merges, then cleaned up.
