# pi-tree-navigator

🌳 Agent-callable session tree navigation for [pi](https://github.com/badlogic/pi-mono).

Lets a pi agent anchor named milestones in its own conversation, then collapse work between them into a model-generated `branch_summary` to free up context. The summary is written by the live model as one more turn of the live conversation, so it is served from the prompt cache on every provider, and the freed context is immediately available to the next assistant turn (even within the same `prompt()` call).

This way you can have a session that looks like this :)

<img width="2686" height="708" alt="image" src="https://github.com/user-attachments/assets/dc3beecf-c18c-4ab2-b5a8-19b9f94d1498" />


## Install

Stable npm release:

```bash
pi install npm:@cad0p/pi-tree-navigator
```

Pre-release npm snapshots from `main` are published with the `next` dist-tag:

```bash
pi install npm:@cad0p/pi-tree-navigator@next
```

You can also install directly from the git source when testing unreleased branches:

```bash
pi install git:github.com/cad0p/pi-tree-navigator
```

**bb:** not supported.

## Publishing

This repo uses [`cad0p/semver-calver-release`](https://github.com/cad0p/semver-calver-release)'s npm-package workflow:

- Pushes to `main` compute the next hybrid SemVer + CalVer version, tag a GitHub prerelease, and publish to npm with the `next` dist-tag.
- Curated release PRs from `release/from-v*` branches bump the base `package.json` version and publish stable npm releases.
- npm publishing uses GitHub OIDC / npm trusted publishing via `.github/workflows/release.yml` (`id-token: write`) and `publishConfig.access: public`.

### Requirements

- **pi 0.87+** (node ≥22.19, which pi 0.87+ itself requires) with at least one model provider configured. The floor is set by `SessionManager.buildSessionProjection` (the context-edit-aware projection used both for the wire context and to number the summary's `{first}` branch start; added in 0.87.0).
- Peer dependencies (the source of truth is `package.json` `peerDependencies`):
  - `@earendil-works/pi-coding-agent >=0.87.0`
  - `@earendil-works/pi-agent-core >=0.87.0`
  - `@earendil-works/pi-ai >=0.87.0` (`isContextOverflow` / `isRecoverableLength`, the overflow checks rewind-driven compaction shares with pi)
  - `typebox ^1.0.0` (used to declare the tool's parameter schema; bundled with pi but listed explicitly so a standalone install resolves correctly).
- Runtime dependency: [`@cad0p/pi-background-work`](https://github.com/cad0p/pi-background-work), loaded on first use by the [idle rewind](#idle-rewind) for `maxBackgroundWait`. If it cannot be loaded, the idle rewind stays off; nothing else uses it.
- After a rewind the extension emits `session_tree` to the other extensions (see [Other extensions hear of a rewind](#other-extensions-hear-of-a-rewind)). pi has no public call for that, so `ExtensionRunner.prototype.createContext` is wrapped to remember which runner made a handler's `ctx`. Edits to the request run through the **public** `context_with_system` event (see “The request is edited, not rebuilt” below). A message written while `/tree` summarizes a branch goes out at once also when that summary fails or is cancelled (pi alone keeps it above the box until the next move or compaction); pi tells nobody that such a summary ended, so `InteractiveMode.prototype.queueCompactionMessage` and `navigateTree` and `abort` of `AgentSession.prototype` are wrapped too (`pi-waiting.ts`). A Stop while messages wait keeps each of them in the chat as the person's own message (`pi-stood.ts`, see [A Stop keeps what waited in the chat](#a-stop-keeps-what-waited-in-the-chat)). The rewind's same-run continuation relies on pi's `turn_end` boundary contract (handlers awaited before the steering drain, returned entries committed, `continue` honoured; public since 0.87). `scripts/pi-upstream-probe.mjs` checks all of it against a pi version.

## What you get

A single agent-callable tool, `navigate_tree`, with three actions:

| action | params | effect |
|---|---|---|
| `anchor` | `name` | Label the current point in the conversation as a milestone. |
| `rewind` | `rewindTo`, `newLabel`, `summaryFocus` | Collapse work between `rewindTo` and the current leaf into a `branch_summary` entry. The tool result only reports the rewind as accepted; the summary instruction follows as a `navigate_tree` message, the model's next reply is the summary, and the extension then branches with it (see [In-band summary](#in-band-summary-80)). A rewind must be the only tool call in its message. The summary is itself labeled with `newLabel`, so you can chain rewinds. `summaryFocus` is required (non-trivial focus required; floor enforced at runtime by `MIN_SUMMARY_FOCUS_LENGTH`). Despite the verb, `rewind` does not restore prior state — it forks a sibling branch from `rewindTo` and continues forward from a model-generated summary; the original subtree is preserved on disk but no longer on the active path. |
| `list` | — | Show all anchors on the active branch with cumulative context %. |

`name` (written by `anchor`) and `newLabel` (written by `rewind`) both share the reserved `anchor:` label prefix; `rewindTo` resolves against that same namespace. Every label written by `anchor` and every `newLabel` written by `rewind` is referenceable by any subsequent `rewind`'s `rewindTo`, and `list` shows all of them. A completed rewind also writes `branch:<newLabel>` on the summary turn of the abandoned branch, so `/tree` can jump back to the full collapsed segment; `branch:` labels are not anchors (`rewindTo` does not resolve them, `list` does not show them).

Labels are unique on the active branch: `anchor` refuses a `name` and `rewind` refuses a `newLabel` that already exists (the `rewind` check runs before summarization), and an existing label is never moved or cleared. The old move-on-collision rename-forward idiom (`anchor x` → `rewind(newLabel=x)`) is retired — a rewind needs a fresh `newLabel`; the existing label stays addressable via `rewindTo`. Manual `/tree` labels can still duplicate; `list` shows every match and `rewindTo` resolves leaf-most. The extension itself also writes one silent label per session leg: `anchor:start` (see [Automatic start anchor](#automatic-start-anchor)).

**Min-savings floor.** A `rewind` that would free fewer than 4,000 tokens (`MIN_REWIND_SAVINGS_TOKENS`) is refused before anything is written. The refusal gives the estimate and the anchor table, never the floor value. The estimate is the larger of two numbers: how much the context estimate drops from the leaf to the anchor, and the collapsed entries' own chars/4 count. The second one matters after a model switch: the anchor's count can rest on another model's tokenizer and read larger than the live context, which made the first number negative (#154). The refusal says to rewind further back when an older anchor in the table would clear the floor, and offers "keep working" only when none would.

**Anchoring is mandated, not suggested.** On every agent start the extension sets a one-line mandate as the `tree_navigator` system prompt section (`before_agent_start`), gated on the tool being active: `navigate_tree: gather all context, then anchor \`context-gathered\`; list anchors and rewind after every milestone or rabbit hole / dead end to keep context low.` The section renders after project context and skills, is re-applied on every prompt, and survives compaction — unlike the `promptGuidelines` bullet it replaced. It is a section rather than a returned `systemPrompt` because a returned prompt forces the whole prompt for the run and drops the sections other extensions write after it, pi's built-in codemode section included. ~40 tokens (159 chars / 4), constant for prompt caching.

## Configuration (`tree-navigator.json`)

The rewind hint, the automatic start anchor, the anchor cap and the idle rewind read one two-layer config file:

| Layer | Path |
|---|---|
| Global | `join(getAgentDir(), "tree-navigator.json")` (`PI_CODING_AGENT_DIR`-aware) |
| Project | `join(cwd, CONFIG_DIR_NAME, "tree-navigator.json")` (`.pi/` by default; read only when the project is trusted — untrusted projects are ignored silently) |

```json
{ "rewindHintReserveTokens": 50000, "anchorStartAfterTurns": 0, "maxAnchors": 10, "idleRewindAfterBackgroundWait": "ui" }
```

A project key, when present, wins (including the hint's disable sentinels); absent → global; absent everywhere → the field's default. File-level problems (non-ENOENT read error, invalid JSON, non-object root) warn and make that layer contribute nothing for *every* field, so the other layer still applies; a missing file is silent. Each field-level invalid value emits its own field-scoped warning when the session has a UI (headless sessions stay silent, like every `ui.notify`).

## Anchor cap (`maxAnchors`)

The active branch holds at most `maxAnchors` anchors (default **10**). Without a cap, a model that always rewinds to the newest anchor (usually the previous rewind's own `newLabel`) stacks one more `branch_summary` on the kept prefix with every rewind, until a rewind frees almost nothing (#141).

- `anchor` is refused when the active branch already holds `maxAnchors` anchors.
- `rewind` is refused when the branch it leaves would hold more than `maxAnchors`: the anchors up to and including `rewindTo`, plus the `newLabel` it writes. At the cap, a rewind to the last anchor is refused; a rewind to the one before it is accepted and folds the newer summaries into one.
- The refusal names no anchor (naming the newest allowed one would pull the model to it). It quotes the rewind-hygiene guideline (the same constant), and its table lists only the anchors a rewind can target: the first `maxAnchors − 1` on the branch.

```text
The maximum number of anchors (10) has been reached on the active branch. To make space, rewind further back than the last anchor: prefer the oldest anchor that keeps what you'd otherwise re-read or re-derive.
Active anchors (root → leaf, % of 1.0M):
   4.1%  start
  …
```

Every anchor table shows only rewind targets: `list`, the hint, the forced-rewind message and the min-savings and anchor-cap refusals list the first `maxAnchors − 1` anchors, root first (a rewind to the anchor at position N keeps N anchors and adds its `newLabel`). Below the cap that is every anchor; on a branch already over it, the hint no longer prints one line per summary in the pile. A hidden label still exists: its name stays taken.

An anchor is an `anchor:` label on the active branch whose name `rewindTo` accepts: `start` and valid manual `/tree` labels included. A manual label with an invalid name (e.g. `anchor:My Thing`) can never be a rewind target, so it is a plain label: the cap ignores it and no table shows it. `branch:` labels are not anchors either. The automatic `start` write is never refused. A branch already over the cap can only rewind to one of its first `maxAnchors − 1` anchors. During a forced rewind, a cap refusal is a validation refusal: it stays visible and does not count as an attempt.

Value: integer **2–1000**, as a number or a digits-only string. An invalid value warns and falls back to the other layer's valid value, else the default (the same rule as `anchorStartAfterTurns`). There is no disable sentinel; set a large value to effectively turn the cap off.

## Rewind hint (optional)

Long autonomous sessions can blow through context silently — the model can't read pi's footer, and `rewind` is a targeted alternative to pi's lossy auto-compaction, but nothing tells the agent *when* to use it. The rewind hint is an opt-in `turn_end` observer that fires **once per crossing**: when the tokens left in the context window drop to the configured reserve, the agent gets a persisted nudge to persist what matters to files and rewind to an anchor. Default: **disabled** (pi's own compaction behavior is unchanged).

Enable it with `rewindHintReserveTokens` (see [Configuration](#configuration-tree-navigatorjson) for the layer paths and the shared file-level failure semantics):

```json
{ "rewindHintReserveTokens": 50000 }
```

- Value: integer **1000–1000000** inclusive — the number of tokens left in the window (`contextWindow − context tokens`) at which the hint fires. A bare number is canonical (`50000`); a digits-only string (`"50000"`, surrounding whitespace allowed) is also accepted. Size it like pi's `compaction.reserveTokens`: it is an absolute budget for the persist + summary turns, so it means the same thing on a 100k and a 1M window. A reserve at or above the window fires on the first observed turn and never re-arms while that window stays (the tokens left can never climb above it); only a switch to a model with a larger window can re-arm it.
- Explicit-disable sentinels: `null`, `false`, `"off"`, `"disabled"` (case-insensitive) — the project layer can switch off a global value.
- Precedence: a project key, when present, wins (including sentinels). Absent → global. Absent everywhere → disabled.
- Invalid value (out of range, non-integer, a string other than digits — signs, decimals, exponents — `true`, object): the hint stays off for the session — no fallback to the other layer's reserve — and its field-scoped warning is shown when the session has a UI.
- One hint per crossing: fires when `tokens left <= reserve`, re-arms after the tokens left climb back above it (a rewind or compaction) or when a rewind lands, so a rewind that leaves the context inside the reserve gets a fresh hint on the next turn; no escalation, no re-fire while spent.
- **Removed in 0.3.0: `rewindHintAtPercent`.** A percentage meant very different budgets on different windows (90% leaves 100k on 1M but 10k on 100k). The key is now ignored with a field-scoped warning pointing at `rewindHintReserveTokens`; migrate by picking the tokens you want left (e.g. `"90"` on a 1M window → `100000`).

When the crossing has at least one `anchor:` label on the active branch, the agent receives a persisted custom message naming every active anchor with its cumulative context percentage — so the model knows a rewind target exists (including the automatic `start`) without a `list` call. The message prints the percentage only, not a tokens-left count: a model reads "N tokens left" as "I am running out of tokens" and stalls instead of rewinding (#114). Mid-run this steers the running loop (one reaction turn in the same run); when the agent is idle it only appends and waits for the user's next prompt, so a rewind the hint asks for while idle stays user-confirmed (the [idle rewind](#idle-rewind) is the one feature that starts a turn while idle):

```text
[navigate_tree hint] Context is at 95.2% of 1.0M. Persist what matters to files now. After the files are written, rewind to the oldest appropriate anchor in a call of its own (no other tool call in the same message or script).
Active anchors (root → leaf, % of 1.0M):
   4.1%  start
  12.0%  context-gathered
```

The same anchor table (cumulative context % at each anchor, root → leaf) ends the min-savings refusal and the forced-rewind message, and is the body of `list` (which adds an `(after: “…”)` preview column).

How a percentage is counted (#138): by default, the newest real usage on the path plus chars/4 of everything after it. That under-counts a stack of branch summaries, which run about 2 characters per token. So when the session file holds a reply below the anchor that recorded its real request size, the anchor uses that real count instead, corrected by the chars/4 of the few messages in between (system entries excluded: pi sends the system prompt once). The reply must come from the same model id, ignoring the provider, because tokenizers differ between models; otherwise the default estimate stands.

With no anchors the extension sends **no model message** (a rewind is impossible) and shows a TUI-only warning explaining how to add one manually: `/tree`, select the entry to rewind to, press `shift+l`, label it `anchor:<name>` (e.g. `anchor:context-gathered`), then ask the agent to rewind to it.

### Per-model reserve (`modelOverrides`)

Different models need different budgets: a model that writes long summaries or grows context fast per turn needs a larger reserve. `modelOverrides` sets `rewindHintReserveTokens` per model. It is keyed like pi's `compaction.modelOverrides`, but each entry takes `rewindHintReserveTokens` (not pi's `reserveTokens`) with this extension's value rules, including the disable sentinels pi does not accept:

```json
{
  "rewindHintReserveTokens": 40000,
  "modelOverrides": {
    "opencode-go/deepseek-v4.1-flash": { "rewindHintReserveTokens": 50000 }
  }
}
```

- Keys are the `provider/modelId` of the active model (as in pi's `/model` list). The reserve is resolved against the live model on every turn, so a mid-session `/model` switch takes effect on the next turn. The crossing is shared across the switch and re-arms whenever the tokens left exceed the active model's reserve, so switching to a model with a smaller reserve (or one with the hint off) can re-arm it and a later switch back can fire again.
- **Aliased providers (pi-fallback-provider).** Each extra account is served by an alias provider — a clone of a base provider's catalog registered under its own id (`opencode-go-2` … `opencode-go-N`) — and its models report the alias as their provider, so an entry keyed by the base provider would never match a turn an alias served. The extension subscribes to the alias map pi-fallback-provider publishes on `pi.events` (`pi-fallback-provider:aliases`: the full `{ alias → base }` map, re-requested on every `session_start`) and looks the exact key up first. Only when it has no entry and the provider is an alias does it try the base provider's key, so one entry for `opencode-go/deepseek-v4.1-flash` covers the base provider and every alias, while an alias-specific entry such as `opencode-go-2/deepseek-v4.1-flash` still wins for that one account. With pi-fallback-provider absent, or a version that does not publish the map, the lookup is exact as before. pi's own `compaction.modelOverrides` stays exact — pi core does not resolve aliases.
- A matching entry wins over the base `rewindHintReserveTokens`, including an entry sentinel (`"off"` disables the hint for that model only) and an entry that enables the hint while the base is off. No matching entry, or no active model → the base value.
- Layers merge per key: a trusted project entry that sets `rewindHintReserveTokens` replaces the global entry for the same model (an entry without it is ignored, so the global entry stays), other keys pass through. As in pi, a matching entry from either layer beats the base value from either layer, so a global model entry beats a project-wide base.
- Entry values follow the base field's rules. An invalid entry value disables the hint for that model (no fallback to the base) with a field-scoped warning. A non-object `modelOverrides` or entry warns and is ignored; an entry without `rewindHintReserveTokens` (e.g. a pasted pi `reserveTokens` entry) is ignored, and so are other keys inside an entry.

### Rewind hygiene (always on)

Independent of the hint, the tool ships one static `promptGuidelines` bullet, present whenever `navigate_tree` is active: **when rewinding, prefer the oldest anchor that keeps what you'd otherwise re-read or re-derive**, persisting durable findings to files first. The bullet is not config-gated (`registerTool` fixes the array at registration), costs ~38 tokens per request (150 chars / 4), and changes the cached system-prompt prefix once per active session on upgrade (the provider-facing tool schema is unchanged).

The second bullet, "don't rewind while a user decision or unresolved question is pending — ask the user instead", was removed in #153: the [idle rewind](#idle-rewind) asks exactly an agent that ended its turn on a question to rewind. The summary instruction keeps unresolved questions unresolved, and the done message quotes the latest user messages (#135).

### Rewind-driven compaction

`rewindHintReserveTokens` is one switch for two things: the hint (an early warning, above) and **rewind-driven compaction**, which takes over when the context still overflows. Wherever the hint is on for the active model (and `navigate_tree` is active), a real overflow forces a rewind instead of ending the run. It needs pi's auto-compaction off; see [Compaction guidance](#compaction-guidance).

It acts only on a real overflow, detected with pi's own checks (`isContextOverflow` / `isRecoverableLength` from `@earendil-works/pi-ai`): the provider's context-length error, a silent overflow (input over the window), or a reply cut short because the context left no room for output. Only a reply from the active model counts, as in pi. There is no prediction and no capping of tool output.

On an overflow, in the same run:

1. The failed reply is hidden from the model (a provider error, or a cut-off reply and its failed tool calls; a silent overflow's complete reply stays).
2. The newest tool results of the batch that caused it are replaced, one by one, until the context fits `contextWindow − compaction.reserveTokens` (pi's reserve for the active model, `compaction.modelOverrides` included) under BOTH counts of it: the calibrated estimate below, and the one pi's output clamp computes for the request that follows — pi-ai's chars/3.5 estimate over the prefix the extension hands back plus every message after it, which leaves `reserveTokens − 4096` of output room. Fitting only the chars/4 estimate is what starved the forced turn in #107 (a 31,530-token request inside the target was still clamped to one output token). When the failed reply carries usage (a cut-off reply or a silent overflow), the calibrated estimate's tail is scaled by the provider's real count: ratio = (real input + cache read + cache write − newest usage) ÷ (estimated tail), never below 1. Each one reads: `[navigate_tree] Output withheld: adding it overflowed the context window (~19k tokens). The call ran; only its output was dropped. Rewind first, then re-run it if you still need the output.` User messages and other extensions' messages are never withheld.
3. The model gets the forced-rewind message:

```text
[navigate_tree] Context overflowed the window (100k): 2 tool results were withheld. Rewind now — only navigate_tree rewind is allowed until it lands.
Active anchors (root → leaf, % of 100k):
   4.1%  start
  12.0%  context-gathered
```

Until the rewind lands, every other tool call is blocked (`list` and `anchor` included). A `codemode` call passes so its script can rewind, but a nested call other than `rewind` is blocked (the gate still means rewind only). A nested call of the codemode call that issued the rewind is the one exception: it cancels the pending rewind and runs (#169), because the solo rule could not see a call the script had not issued yet, and blocking it would silently drop what the script asked for. A reply without a `rewind` call is hidden and the same request is sent again, 3 attempts in total. A `rewind` refused by validation (min-savings floor, unknown anchor) stays visible and does not count. An accepted `rewind` runs the normal in-band flow (summary, branch, continuation), and the gate lifts when it lands. The hint does not also fire during it.

When it cannot recover, the run ends with one error message, and the gate lifts:

```text
[navigate_tree] Context overflow recovery failed: <reason>. The session is at the context limit; rewind manually with /tree, /compact, or start a new session.
```

Reasons: `the context overflowed again during the forced rewind` (one forced rewind per overflow, as pi gives up after one compact-and-retry), `no rewind after 3 attempts` (also when the rewind's summary fails 3 times), `no anchor to rewind to` (an overflow before any anchor exists; the automatic `start` is not written on an overflowed run), `the context is still over the limit after withholding tool results` (an overflow while a voluntary rewind waited for its summary, when withholding cannot make room; also when a fresh forced plan cannot fit the target after withholding, where the forced message would only be starved again), `the forced rewind was aborted` (Esc), and `the run ended before the rewind`. Another rewind failure during a forced rewind ends it with that rewind's reason.

An overflow while a voluntary rewind waits for its summary keeps the model's rewind: the summary attempt is hidden, tool results before the `rewind` call are withheld, and the summary request is sent again.

There is no limit after a landing: if the rewind freed too little and the context overflows again later, that is a fresh forced rewind.

### Compaction guidance

**Either-or.** With `rewindHintReserveTokens` set and pi's `compaction.enabled` true, both the hint and rewind-driven compaction are off, and each crossing shows this TUI error instead of the hint: `navigate_tree: the rewind hint and rewind-driven compaction are off because pi's auto-compaction is on. Disable compaction.enabled or remove rewindHintReserveTokens.` pi's default is `true`, so set it off in pi's `settings.json` (global or trusted project):

```json
{ "compaction": { "enabled": false } }
```

`anchor`, `list` and `rewind` keep working either way, and pi's own compaction (when on) works as before. pi's compaction settings are read from the session's live settings (the ones pi decides from) at each crossing and each overflow, so a `/settings` change applies at the next one. Before the session is captured (its first prompt) they are read from disk with the session's project-trust decision.

**Headless sessions (subagents).** A headless session with the hint set and pi's compaction on (pi's default, or enabled by a project or agent) runs silently without the hint and without rewind-driven compaction: there is no UI for the error.

**Reserve ordering.** The hint must fire before rewind-driven compaction's target: `rewindHintReserveTokens` ≥ the active model's `compaction.reserveTokens` (`compaction.modelOverrides["<provider>/<modelId>"].reserveTokens`, else `compaction.reserveTokens`, default 16384). Size it well above that to leave room for the persist and summary turns. With compaction off, session start warns per model when it is below (both still run), e.g.: `rewindHintReserveTokens (10000) is below pi's compaction.reserveTokens (16384) for anthropic/claude-haiku-5-5: rewind-driven compaction may fire before the hint, giving the model no time to prepare and persist what matters to files.`

**Room for the forced turns.** The target `contextWindow − compaction.reserveTokens` must hold the forced message, the rewind call, the summary instruction and the summary, thinking included. At high thinking levels size pi's reserve per model, e.g.:

```json
{ "compaction": { "modelOverrides": { "anthropic/claude-haiku-5-5": { "reserveTokens": 30000 } } } }
```

The thinking level is not changed for the forced turns, so they stay cached.

## Idle rewind

When a session goes idle and the user comes back after the prompt cache expired, the whole context is sent again at the cache-write price (Opus 5.5 at 200k: about $1). pi's idle cache warming (`cacheWarming: "idle"`) keeps the cache alive for 30 minutes after the last request, then stops. The idle rewind uses that window: just before the cache expires, it asks the agent to rewind. The summary turn reads the cache, and the next turn sends a small context instead of the whole one.

**When it fires.** `maxBackgroundWait` minutes (from [`@cad0p/pi-background-work`](https://github.com/cad0p/pi-background-work)'s `background-work.json`, default 30; for a model whose prompt-cache lifetime pi knows it is calculated: the lifetime times the refreshes pi sends while idle, 5 × 6 = 30 for Anthropic) after the **start of the last provider request**, with the agent idle since. Nothing that runs in the background holds it back, because after this point the cache expires whatever still runs. A timer, a command or an agent goes on, and its result comes to the shortened session. The value is used as is: at 30 minutes the request goes out while the cache from pi's last warm (~27 minutes) is still alive, and subagents that still work report just before the cap (2 minutes ahead), which starts a turn and the count again, so firing earlier would collide with them.

Before sending, these must all hold, checked twice, one second apart (work that ends at that very moment starts its turn first):

- the agent is idle, no message is queued and the context isn't being compacted;
- `navigate_tree` is active, no rewind is in flight, there is an anchor, and a rewind to the oldest anchor would pass the [min-savings floor](#what-you-get);
- the rewind pays for itself (#157), below.

**Does it pay?** The same model as pi's idle cache warming (`evaluateCacheWarming`), with the session model's prices (pi-ai's `calculateCost`, one request at a time):

```text
expectedSavings = 0.65 × missAvoided − rewindCost ≥ 2,000 tokens at the model's cache-write price
```

- **P** is the last request's prompt: the latest reply's `input + cacheRead + cacheWrite` (the context estimate when no reply since the last branch summary has them). **K** = P − the min-savings estimate is what the rewind keeps, and **S** = K + 1,200 tokens of summary.
- **missAvoided**: the user's return after the cache expired writes the whole prompt, P without the rewind and S with it. It is priced at `cacheWrite`, or at `input` when the model has no cache-write price.
- **Warm or cold.** The idle turn reads P from the cache only while the cache is still warm when it goes out. If it expired, the idle turn writes P again and the summary turn reads that entry back (the miss is paid once, on the idle turn). The session knows: pi's effective `cacheWarming` mode, whether pi can replay its last request (`isCacheWarmingReplayable`: an Anthropic request with thinking on warms only for a model flagged `compat.forceAdaptiveThinking`), the thinking level the last reply recorded, whether pi's own `evaluateCacheWarming` would keep refreshing at this prompt size (pi stops below its own $0.05), and the entry's lifetime (`model.promptCache`), against pi's 30-minute idle horizon (see [A cold cache](#a-cold-cache)). An unreadable fact keeps the warm price.
- **rewindCost**: the idle turn and the summary turn each read P from the cache. The turn after the rewind reads K and writes the summary and done message (2,000 tokens); since #159 its kept part is a [cache hit](#limitations). Output is 300 + 1,500 + 200 tokens.
- **0.65** (`IDLE_REWIND_RETURN_PROBABILITY`) is how often the user comes back at all after 30 minutes idle, measured on our own sessions with `scripts/idle-return-rate.cjs`: 65.5% for root sessions with at least two user messages (74% with five or more; 1% for subagent children, which the `"ui"` default skips). pi's 0.15 answers another question (a request before the cache expires).
- **The floor is 2,000 tokens at the session model's own cache-write price** (`IDLE_REWIND_MINIMUM_EXPECTED_SAVINGS_TOKENS`; `input` when the model has no cache-write price) ([#253](https://github.com/cad0p/pi-tree-navigator/issues/253)). It is a number of tokens and not a sum of money, because a sum of money is absolute against a per-token price and so quietly picks a price tier: as the fixed $0.01 it was ([#171](https://github.com/cad0p/pi-tree-navigator/issues/171), a fifth of pi's $0.05) it asked `deepseek-v4.1-flash` ($0.3/M) for a 79k prompt, `mistral-5-flash` for 146k and `ministral-3b` for one longer than its whole window, where Opus 5.5 fired at 29k — 5k kept, all. Priced in tokens the floor travels with the model, so every model fires at about the same chat length, and the scale of the model stops mattering: a model that costs twice what Opus does fires at exactly the same prompt (both sides of the comparison are prices, so both scale), and 2,000 tokens are $0.06 on a $30/M model and $0.0002 on a $0.1/M one — the same decision at a different size. At Opus 5.5's $5/M cache write 2,000 tokens is exactly the $0.01 it was, so Opus fires where it always did.
- A model without prices (local, free) never fires, like pi's "cache economics unavailable".

What the floor comes to, at pi-ai's prices (P is where the rewind starts paying, computed from the committed `evaluateIdleRewind`):

| model | $/M: input, output, cache read, cache write | P at K = 5k / 26k / 50k | as the fixed $0.01 was |
|---|---|---|---|
| `claude-opus-5-5` | 4, 20, 0.2, 5 | 29k / 54k / 83k | 29k / 54k / 83k |
| `claude-opus-5` | 5, 25, 0.5, 6.25 | 34k / 65k / 101k | 33k / 64k / 100k |
| `deepseek-v4.1-flash` | 0.3, 1.2, 0.007, — | 27k / 51k / 77k | 79k / 103k / 129k |
| `mistral-5-flash` | 0.21, 0.6, 0.025, — | 35k / 75k / 119k | 146k / 185k / 230k |
| `ministral-3b` | 0.1, 0.1, 0.01, — | 24k / 59k / 99k | no prompt in its 131k window |
| `zai-glm-5-3-flash` | 0.15, 0.5, 0.03, — | 63k / 135k / 216k | 322k / 393k / 475k |

Opus 5.5 is the reference and does not move; at 200k with 6k kept it saves about $0.50 per stretch, as before. What still moves the firing point is a **ratio** between the model's prices, never their level: a cache read that costs a fifth of the input (`zai-glm-5-3-flash`) makes the rewind's own two cache reads dear, so it starts at 63k instead of Opus's 29k, and a cache read that costs a third of the write price or more never pays at any length, because the only term that grows with P is the rewind's own two cache reads of it (it pays at length only while `0.65 × write > 2 × cache read`) : the expected saving grows with P only while `0.65 × write − 2 × cache read` is positive, i.e. below 0.325, so such a model waits for a prompt no chat reaches. They are in pi-ai's catalogue among free-tier gateways and paid models alike. Thinking output on the summary turn adds cost the model does not count, more of it where output is dear.

**What it costs.** On a cheap model the money is tiny: on `mistral-5-flash` at 35k with 5k kept the rewind spends $0.0035 to spare a miss of $0.0060, and because 35% of these stretches end without a reply the expected gain is $0.0004 per stretch — a fraction of a cent of real money, a few cents a month of ordinary use. What is not tiny there is the other half of the trade: the rewind collapses the work into a 1,200-token summary, and the summary costs the same detail on every model. So on a nearly free model this extension now buys a shorter chat for a fraction of a cent, where it used to leave the whole chat standing because the cents could not add up; turn it off with `idleRewindAfterBackgroundWait: false` if the detail in the chat is worth more to you than that.

Any failed check skips the stretch. It fires at most once per idle stretch: the turn it starts does not re-arm it, and only the user's own input (typed, or an RPC prompt) does. A new run or any input cancels a pending timer.

**The message** (`navigate-tree-idle-rewind`, shown in the chat, starts a turn):

```text
[navigate_tree idle] No activity for 30m and the prompt cache expires soon. Work that still runs in the background goes on, and its result comes to this session after the rewind: don't wait for it or stop it. Persist what matters to files now. After the files are written, rewind to a low-context anchor in a call of its own (no other tool call in the same message or script), to save cost on the cache miss when the user resumes this thread.
Active anchors (root → leaf, % of 1.0M):
   4.1%  start
  12.0%  context-gathered
```

Its ask is not the context hint's (`the oldest appropriate anchor`): there, *appropriate* means enough context freed to keep working. Idle has no work left to keep going — the only cost left is the user's cold return, and it falls with the context left behind — so the idle message asks for a **low-context** anchor ([#173](https://github.com/cad0p/pi-tree-navigator/issues/173)).

The done message of a rewind that this message started ends with `The user has not replied since before the rewind. Restate what you need from them, if anything, then end your turn.` instead of "Your next action is …": the user, not the summary's Next Steps, is what the agent waits on.

**The cost note.** With pi's cache-miss notices on (`notices.cacheMisses`), the TUI also shows `navigate_tree: rewinding after 30m idle to avoid a cache miss on your next reply (~$0.96)`. The cost is the gate's `missAvoided`, printed with two decimals from $0.005 up. On a model priced like Opus that is always printed (`missAvoided` is at least $0.0154 there, so the smallest figure is `(~$0.02)`); on a cheap model the miss the rewind spares can be a fraction of a cent, and below $0.005 the note names no sum at all rather than `(~$0.00)` (a `ministral-3b` wake at 24k spares $0.0018). It is a custom entry: the model never sees it.

**Config.** `idleRewindAfterBackgroundWait` in `tree-navigator.json` (see [Configuration](#configuration-tree-navigatorjson)):

| value | behaviour |
|---|---|
| `"ui"` (default; `true` is an alias) | fires only in sessions with a UI |
| `"always"` | also fires in RPC and SDK sessions, such as subagent children. Opt-in: there, a turn nobody asked for can reach a parent as a report |
| `false`, `null`, `"off"`, `"disabled"` | never fires |

An invalid value warns and turns the feature off for the session, with no fallback to the other layer (the feature starts turns on its own). `pi -p` exits when the run settles, so it never reaches the timer.

**A cold cache.** If pi's `cacheWarming` is not `"idle"`, if pi cannot replay the session's request under its thinking level, if pi's own warming would stop at this prompt size, or if `maxBackgroundWait` is over pi's 30-minute warming window, nothing refreshes the entry and it expires a few minutes after the reply. The wake then reads nothing: its first turn writes the whole prompt again, so the gate prices it that way and does not fire unless that price still pays. On `claude-haiku-4-5` at 84k with thinking on — pi never warms it — the rewind costs $0.1273 instead of $0.0305 and the expected saving turns negative, so the wake is simply skipped, with no message, and the user's return pays the miss it would have paid anyway. (The one TUI warning about a cold cache is pi's own `cacheWarming` setting or a wait past the window, and it appears only on the first idle stretch of such a session.)

## Automatic start anchor

Independent of the hint, the extension writes a silent `anchor:start` label so every session leg has a guaranteed low-floor fallback rewind target with no user action. By default (X=0) it labels the first user prompt — the leaf right after it, before the first assistant reply — so the floor is only the base load (system prompt + first message). With X ≥ 1 it labels the X-th turn of the agent run instead (or the run's end if it finishes earlier). `start` shows up in `list` output like any other anchor; nothing else model-visible changes.

Why 0 (#116): on small windows the first turns are expensive. Haiku 5.5 subagents (100k) measured 12–15k at the first prompt but 19–40k after two turns, and a session landing at 40% on every rewind refilled the window with re-reads before making any edit. In isolated replays the first-prompt anchor gave more working room and did not make the retained first prompt take over after a rewind (the stale-request re-answers happened at X=2, where the retained turns show the agent working on the old request). It also gives rewind-driven compaction an anchor when the very first reply overflows (#104).

`anchorStartAfterTurns` (see [Configuration](#configuration-tree-navigatorjson)):

- Value: integer **0–50** inclusive. `0` = the first user prompt; `N ≥ 1` = the N-th turn of the run. A bare number is canonical (`0`); numeric strings (`"0"`) are accepted. Default **0**.
- **Non-optional**: unlike the hint, an absent `anchorStartAfterTurns` — or no config file at all — still fires at the default; absence is never a warning.
- Invalid value (out of range, decimal, non-numeric string, `null`, `false`, object): a field-scoped warning, then the other layer's valid value applies, else the default 0 — a touched-but-invalid value must not disable a non-optional feature.
- Precedence: trusted project > global > default 0.
- Kill switch: `PI_NAVIGATE_TREE_START_ANCHOR=0` suppresses the write, read at write time (a mid-process change applies without `/reload`).

Behavior and edge cases:

- **First prompt (X=0)**: written when the run's first assistant message starts (pi persists the prompt, and any context messages sent with it, just before), so it lands even if that reply errors or overflows. The first `turn_end` and `agent_end` back it up.
- **Run-bounded (X ≥ 1)**: X counts native turns of the current agent run. A run shorter than X anchors at its end (`agent_end`); `agent_end` fires on completed, aborted, and errored runs, so settlement always happens by the end of the first run (with X=2, even a one-turn run anchors at turn 1). An overflowed turn is never anchored.
- **Once per session**: `start` marks the start of the current session leg. Once the label is written — or found already on the active branch (e.g. a manual `/tree` label) — the extension never writes it again in that session, including later prompts and agent loops. `/reload` re-evaluates only via the existence check, so no duplicate is ever written.
- **Every session**, including subagents, gated only on `navigate_tree` being in the active tool set (headless included).
- **Labels are unique** (see [What you get](#what-you-get)): the tool refuses a duplicate `name`/`newLabel`, so `start` is never moved or overwritten by the agent. A manual `/tree` duplicate remains possible; `list` shows both and `rewindTo` resolves leaf-most.
- Silent by design: a label entry only — no model message, no UI.

## How it works

A typical autonomous-loop pattern:

```
agent: navigate_tree(action="anchor", name="impl-start")
  → [anchor 'impl-start'] set at 1.9% of 1.0M (after: “implement the parser”)

agent: ...does work, runs tools, accumulates context to 30%...

agent: navigate_tree(action="rewind", rewindTo="impl-start", newLabel="impl-end",
                     summaryFocus="record only the public API of the parser
                                   and the open issue with edge case X")
  → [navigate_tree] Rewind to 'impl-start' accepted (collapse as 'impl-end'). Follow the
    navigate_tree message below to complete it.
  → [navigate_tree]
    Summarize only messages 4 onwards in the conversation above ... (the summary instruction)

agent: ## Goal ... ## Next Steps ...        ← the summary, a plain live turn (cache hit)
  → [rewind to 'impl-start' · collapsed as 'impl-end'] · context 30.4% → 4.1% of 1.0M
    The latest user messages are "the parser API looks right, now fix edge case X"
    (2026-11-13 07:41 UTC, entry 56ad7a72) and "rewind before you start"
    (2026-11-13 07:44 UTC, entry a5797868), inside the collapsed work. "can you
    sketch a parser for the config format?" (2026-11-10) is older; it is not a new
    request.
    The full session history, with your messages and the user's, is in
    /home/me/.pi/agent/sessions/--home-me-parser--/2026-11-13T07-02-44-000Z_….jsonl.

    Your next action is Next Steps item 1: "Fix edge case X in parse()."

agent: ...continues with the freed context, the next API call is back at ~4%...
```

The freed context is available to the **next assistant turn within the same `prompt()` call**, not just on the next user prompt. This is the key feature — autonomous agents don't have to wait for a user round-trip to benefit from a rewind.

## A Stop keeps what waited in the chat

pi alone gives everything that waited back, joined into one text in the message box. Here, pressing Esc (or an extension's Stop, or closing the session) while messages wait leaves each of them in the chat as the person's own message, in the order it was written, unanswered: nothing goes back into the box — a half-written draft in it stays exactly as it is — and no request goes out. pi's stop still happens: the answer that was streaming ends as it would.

Going on reads them all in one request. Either the next message the person writes (they are ordinary messages in the history) or Enter on an empty box, and only while such messages stand, unanswered, at the end of the conversation: one dim line above the box says `Press Enter to go on with them` for exactly that long. There is no Ctrl+Enter — many terminals cannot tell it from Enter — and Enter on an empty box in any other chat does nothing, as in pi alone. Going on is pi's own "carry on with no new text", the call it makes after a provider error (`agent.continue()`), started through `AgentSession._startRun` so the session counts as busy, compacts and emits `before_agent_start` as any run does.

They are real session entries, so a session opened again shows them and the line works there too; a small `navigate-tree-stood` entry in front of each says it stood after a Stop (markers only, never sent to the model). A Stop during a session-tree summary is the same rule: pi's Esc there calls `abortBranchSummary`, so that is wrapped as well — the message stands and nothing is sent. A summary that *fails* still sends what waited at once, as before.

Alt+Up (`dequeue`) does not come through the stop path and keeps pi's behaviour: the queued messages go back into the box to be edited. So does a move in the tree, which calls that method without the option: it is a move, not a Stop. Not covered, with an issue of its own: messages that wait when the CLI is closed or crashes are still lost — and a CLI closed in the instant between a Stop and the messages taking their place loses nothing either, because each text is written down as it leaves pi's queue and the next start offers it in the box.

Every method and field this uses is checked, and one that is not the expected shape makes `pi-stood.ts` step aside quietly: pi's own behaviour (into the box) then stays. `scripts/pi-upstream-probe.mjs` checks the names against a pi version.

## Pi Roam

The same rules run on pi's Durable engine: in [Pi Roam](https://pi.dev) (`plugin.ts`, `worker.ts`, `web.tsx`) and in bb, the app a piercloud had before it (`durable/index.ts`). Both load one archive, `pi-tree-navigator-<version>-pc.tar.gz`, attached to each release and built by `pnpm run pack:pc`. In a Pi Roam of your own: `pi-roam plugin install npm:@cad0p/pi-tree-navigator`.

- `extensions/navigate-tree/core.ts` holds every rule and imports nothing of pi at run time; `pi-kit.ts` is where a host hands it pi's functions. `index.ts` does that for the pi CLI, `durable/pi.ts` for the two apps (bundled, since neither app has pi's packages).
- `durable/mirror.ts` replays a chat's Durable entries into pi's own in-memory `SessionManager`; what the core writes there goes back to the chat as `tree.*` entries. Nothing is stored twice. The messages of a request come from Durable's own reading of the chat, never from the replay.
- `durable/chat.ts` turns Durable's hooks into the pi events the core listens to. A reply the core answers in the same run is stored as a tool round with one hidden `navigate_tree` call, because Durable goes on after a tool round and never after a final answer.
- Settings are the pi CLI's files (`tree-navigator.json`, `background-work.json`, `settings.json`) in the app's pi folder. On a piercloud, Pi Roam also takes `tree-navigator.json` and `background-work.json` from the `.pi` of the chat's folder, once the person let that folder bring settings (`Symbol.for("pc.subagents.project-file")` answers their text). A changed `tree-navigator.json` counts from the next run. Anywhere else a chat folder's own files are not read.
- Another Pi Roam plugin can tell the model something after a rewind, as an extension does on `session_tree` in the CLI: it puts a function under its name into the `Map` at `globalThis[Symbol.for("pi-tree-navigator.rewound")]`, and makes that `Map` when there is none. The function gets the conversation's key, the texts of the user's side the chat still shows, and a context; the text it answers goes right behind the summary, `undefined` adds nothing. The rewind waits 15 seconds at most.

In Pi Roam a person can go back too: a side pane shows the chat's tree with the rows, the filters and the search of the CLI's `/tree`. It opens with double Escape (`doubleEscapeAction`), from the command menu and with the + beside the tabs. Picking a row asks whether to summarize the branch that is left (`branchSummary.skipPrompt`), and a message you wrote comes back into the message box. "Show in chat" only scrolls there, through Pi Roam's own link to a message: it writes nothing, works for everyone who may read the chat, and works on every branch, because Pi Roam goes on drawing the ones the chat left. No link leads to a step or a compaction, so the button then shows the message next to it and says so. `durable/tree.ts` makes the rows and `pane.tsx` draws them; the move is one `tree.move` entry in the chat.

The command menu's "Download chat and system prompt" is the CLI's `/export`: pi's own page of the whole chat with all its branches, for whoever may read the chat. pi's code makes that page, empty, when the archive is packed (`durable/export-page.ts`); the browser puts the chat into it (`export.tsx`).

What differs from the CLI:

- The exported page is light or dark as the reader's system is, and light on paper; the CLI's has the theme that was on.
- When someone else than you wrote in the chat, the exported page names the writer of each message. Agents are always named. It also shows, with a dashed border, what people said to each other without asking the agent.
- The contents of what a message mentions are folded under it. They are the ones the agent got. You get them when you may open the thing in Pi Roam at the moment you export and either had written in the chat by then or would read the same in it today. For the rest, and for everything from a widget, the page has a line with its name that says why; the `.jsonl` leaves them out. Whether a long text that was cut, or a picture that Pi Roam made smaller for the model, is still the same can't always be told; then it counts as changed. A message that may have waited in the queue counts as sent when the last message came that surely had not.
- The `.jsonl` has the same contents, under the same rule, as text of the message, because pi has no other place for them. With several writers it also has the line that tells the model who wrote. Neither file has people's ids.
- The exported page shows the direct calls of other tools than pi's own as plain text.
- What a rewind or a person leaves behind stays on screen, above a line that says so.
- The tree pane has buttons instead of keys: Copy and Name are under the row you pick, the filter is a list. It has no token count on a compaction.
- `doubleEscapeAction: "fork"`, and a `/fork` name in a "/" list, open the pane on your own messages with one choice, "Fork here": that goes to just before the message, with no summary, and your words go back into the message box to edit. **The CLI's `/fork` starts a new chat; this is a new branch of the same chat,** which the tree goes back to. Pi Roam has no way to start a chat from a message (its own note, ERNDL-1632); when it does, this becomes it. If the box already holds unsent text, it is never overwritten: a line says so and Copy gives you your message back.
- A message sent while the summary of a branch is written waits, as in the CLI, and is sent from the new place. When the summary fails or is cancelled it is sent at once, from where the chat still is, in the CLI too. One difference: after a restart in the middle the summary is written again here and the message goes out after it, where the CLI puts it back into the box.
- The idle rewind runs in every chat a person has written in, with or without an open page. It never runs in a subagent's chat or in one only agents wrote in.
- The idle rewind's timer survives a restart and an update of the plugin. It isn't stored when no rewind could come of it (no anchor, too little to save, an expired cache), so such a chat isn't started for it; a new anchor or a move in the tree stores it after all. If the prompt cache expired meanwhile, there is one line instead of a rewind.
- A rewind to an anchor older than a compaction or a `/clear` misses the cache once.

## Implementation notes

Why this is more involved than just calling pi's `branchWithSummary`:

1. **The summary is written in-band (#80).** The rewind tool does not call a summarizer. The summary instruction arrives as a `navigate_tree` message right after the rewind's tool result, so the live model writes the summary as its next turn and the tree moves only after that turn ends (see [In-band summary](#in-band-summary-80)). Nothing is in flight when `branchWithSummary` runs, so the rewind's own `tool_use`/`tool_result`, the instruction message and the summary turn all stay on the abandoned branch and the new branch is structurally valid without any synthetic message.

2. **The request is edited, not rebuilt (#122).** pi builds every request from the session (`buildSessionProjection`), so the turn right after a mid-loop rewind already sees the rewound chain. `extensions/navigate-tree/request-view.ts` changes only what the session cannot say: a pending rewind ends the conversation at its instruction, a failed rewind's result is an error, replies measured before a `context_edit` lose their usage, and a forced turn gets its size. All of it runs in `context_with_system`, and a request with nothing to change is left alone. So other extensions' edits stay, and a system prompt that changes mid-chat stays an update behind the cached messages. A handler that changes anything in `context` makes pi fold those updates into the leading prompt, and each one then misses the whole prompt cache. Rewinds that can't go on are ended at `turn_start`, before pi builds the request. The leading prompt is also moved to the front: pi sends it as the system prompt only when it is the first message, and an extension that writes at session start gets ahead of it.

3. **pi refreshes its own messages.** A rewind lands in a `turn_end` handler. Right after it pi commits what the handler returned and rebuilds `agent.state.messages` from the session, so the extension doesn't.

4. **`summaryFocus` is mandatory.** The summary is the only thing the agent will see of the collapsed work. The first time the agent uses `rewind`, blanket prompts produce vague summaries; subsequent rewinds are weaker. Forcing the agent to articulate `summaryFocus` (appended to the summary instruction as `Additional focus:`) measurably improves what survives.

### In-band summary (#80)

Earlier releases summarized with a separate request: first pi's cold `generateBranchSummary` (re-billing the whole branch), then a replay of the captured live request (#33/#75) that hit the cache only while the replay stayed byte-identical to the live turn, with fallbacks (`stale-capture`, `capture-diverged`, `overflow`, ...) that re-billed cold. A separate request also cannot reach a provider that serves turns from its own session, such as pi-claude-bridge. The summary is now just the next turn of the live conversation:

1. **`rewind` (tool call).** Refuses a rewind that shares its assistant message with other tool calls (`rewind must be the only tool call in its message — re-issue only the rewind, alone. The other calls in this message ran normally.`) and a rewind issued from a codemode script that is not the script's first nested call (the same rule, without the last sentence: `rewind must be the only tool call in its message — re-issue only the rewind, alone.`). A script whose first nested call is a `rewind` is accepted like a direct one; a nested call dispatched before it refuses it with the batch message above (the siblings run normally), and a nested call dispatched after it cancels the pending rewind (#169): the rewind's tool result becomes `Rewind cancelled: another tool call ran after the rewind. Nothing was collapsed. Re-issue the rewind, alone.`, that call runs, and the run continues. Otherwise validates as before (names, `summaryFocus`, label uniqueness, the minimum-savings floor), records a pending rewind for the session, and returns a short result: `[navigate_tree] Rewind to '<rewindTo>' accepted (collapse as '<newLabel>'). Follow the navigate_tree message below to complete it.` The tree does not move yet.
2. **The instruction message.** The rewind turn's `turn_end` returns a `navigate-tree-summary-request` custom message as a boundary entry with `continue: true`: `[navigate_tree]`, a newline, then the eval-approved r5d instruction with `{first}` (the 1-based number of the first collapsed message in the projection the model sees) and `Additional focus: <summaryFocus>`. pi commits it right after the rewind's tool result and before queued steers. The model receives it as a user message rather than as a tool result, so it no longer reads like an instruction injected through a tool. In the TUI it renders as one line, `[rewind to '<rewindTo>' · collapse as '<newLabel>'] · summarizing · context 30.4% → ~12.0% of 1.0M` (the `~` figure is the estimate at the anchor before the summary is added), and expands to the full text.
3. **The summary turn.** The model's next reply is the summary: an append to the live conversation, so it is served from the prompt cache like any other turn. While the rewind is pending, the request is frozen at the instruction message: the `context_with_system` handler drops every message after it (changes of the system prompt stay), so steers and other extensions' messages that arrive meanwhile are not sent, and every retry sends the same messages. Every tool call is blocked (TUI-only reason: `navigate_tree: blocked: the model tried to call a tool instead of summarizing.`).
4. **`turn_end`.** A text-only turn with the r5d `## Goal` heading completes the rewind: any preamble before `## Goal` is dropped, the summary turn is labeled `branch:<newLabel>`, the stored `branch_summary` gets upstream's preamble and `<read-files>`/`<modified-files>` lists (tool calls of hidden attempts excluded), `branchWithSummary` forks from the anchor, the label is written, `agent.state.messages` is refreshed and `session_tree` is emitted. The continuation message (`customType: "navigate-tree-rewind"`) is delivered in the same run, so the rewound context reaches a real turn — and the footer's token count updates — without a user prompt.

A summary attempt fails when it calls a tool, has no `## Goal` summary (including an empty or thinking-only reply), or is cut off (`stopReason: "length"`); a cut-off reply that also calls a tool counts as cut off. A failed attempt is hidden from model context (`context_edit` with `null` on the assistant and all its tool results, together) and the same request is sent again with nothing appended. After `MAX_SUMMARY_ATTEMPTS` (3 in total) the rewind fails: the instruction and the attempts are hidden, the rewind's tool result is replaced with the failure text for the last attempt's cause, and it is sent as a tool error (`isError: true`):

```
Summarization failed: no summary after 3 attempts (last: cut off). Nothing was collapsed. Try again with a tighter summaryFocus.
Summarization failed: no summary after 3 attempts (last: called a tool). Nothing was collapsed. Try again; the reply after the rewind must be only the summary.
Summarization failed: no summary after 3 attempts (last: no '## Goal' summary). Nothing was collapsed. Try again; the reply after the rewind must be only the summary.
```

Every other way a pending rewind can end goes through the same path, so the model always sees its rewind call fail and no instruction is left behind in context:

- Esc during the rewind turn or a summary attempt, a new prompt while pending, a run that settles after a provider error with no retry, or a restart with a rewind in flight: `Summarization aborted. Nothing was collapsed.` (an aborted attempt is hidden too; no `continue`).
- `Summarization failed: <reason>. Nothing was collapsed. Try again.` with `continue: true` where a boundary is available. The reasons are: `'<rewindTo>' is no longer on the active branch`, `a label '<newLabel>' now exists on the active branch`, `the branch could not be written (<error>)`, `the context was compacted` (detected at `session_compact`, before the next request), `the run ended before the summary` (`agent_before_settle`, when another handler left the run settling), and `the summary request could not be delivered` (the instruction message never reached the session, e.g. because another extension's invalid boundary draft made pi drop the list).

A provider error keeps the rewind pending without spending an attempt (pi's auto-retry or pi-fallback-provider continues the run); `agent_end` no longer drops it. Each ending is persisted: at a boundary as drafts, otherwise with `appendContextEdit` and `appendEntry`. A `navigate-tree-rewind-outcome` custom entry (`toolCallId`, `status`, `reason`, `text`, `rewindTo`, `newLabel`, `hiddenIds`, `toolResultEntryId`) records it. It renders in the TUI as `[rewind to '<rewindTo>' · collapse as '<newLabel>'] · failed: <reason> · nothing collapsed` (or `· aborted · nothing collapsed`). The `context_with_system` handler uses it to send the rewind's tool result with `isError: true`. On `session_start`, an instruction on the active branch with neither a `branch:<newLabel>` label nor an outcome entry after it gets an aborted ending.

The continuation message is short and quotes three things (#135): the last two user messages inside the collapsed work (first 160 characters each, with their time and entry id), the newest user message still in context above the summary (first 80 characters, with its date), and the first item of the summary's `## Next Steps` (first 200 characters). Two collapsed messages rather than one, because the newest is often no request at all ("rewind now", "ok"); nothing classifies them. With only one collapsed user message the sentence starts `The latest user message is "…"`. A model that still sees an old request in its context, and no newer one, tends to answer it again after a rewind; telling it "earlier messages are history" did not stop that, showing it the newer message did (measurements in [`scripts/rewind-repro`](scripts/rewind-repro/README.md)). When no user message was collapsed the first sentence becomes `The user message "…" (<date>) predates this branch_summary; it is not a new request.`; when the summary has no list item under `## Next Steps` the last line is `Resume the branch_summary's Next Steps.`

A quote is cut, and a model that sees the "…" can take it for lost text and ask the user to repeat themselves (#147). So each collapsed quote carries its entry id, and a line under the quotes names the session file, where the collapsed work is still stored, every branch included: `The full session history, with your messages and the user's, is in <path>.` The path is the literal `sessionManager.getSessionFile()` (the `read` and `grep` tools do not expand `$PI_SESSION_FILE`, which pi sets only for bash). The line is left out when the session is not saved to a file; with no user message to quote it is its own paragraph, and after late messages it comes after their note. Searching that file is up to the model for now; a dedicated history tool is #146.

Input that arrives after the rewind call (user steers, other extensions' messages such as subagent results or timers) is hidden while the rewind is pending. On success it is re-appended onto the new branch in its original order, and the continuation message flags it as new and still unanswered instead of quoting a user message (the next step follows as `Then your next action is …`). On failure it simply becomes visible again, right after the failed rewind's tool result. To pick a different anchor, press Esc and ask again; a steer without Esc does not cancel the rewind.

The continuation message is returned as a `turn_end` boundary entry with `continue: true`: pi commits it right after the handler, before draining queued steers, and guarantees one more provider request — so it lands ahead of anything typed meanwhile and the run continues even after a text-only summary turn. Its `details` carry `status`, `rewindTo`, `newLabel`, `targetId`, `summaryId`, `collapsedEntries`, `contextBefore`/`contextAfter`, `contextWindow`, `summaryAttempts`, `historyRewriteNotified`, `reappendedLateMessages`, and the file lists. The rewind hint stays silent on any turn a rewind owns.

### Other extensions hear of a rewind

After every rewind the extension emits `session_tree` with the payload pi's own `navigateTree` emits (`newLeafId`, `oldLeafId`, `summaryEntry`, `fromExtension: true`). [pi-napkin](https://github.com/cad0p/pi-napkin) uses it to bring the notes that changed, pi-claude-bridge to rebuild its session (below). It goes out whatever started the turn: a typed message, a timer or a finished subagent, also right after `/reload` (#99, #124). `details.historyRewriteNotified` on the continuation message records it. When it is `false` (pi changed, or the emit threw) the rewind itself is complete, and the person gets one notice.

### History-mirroring providers (pi-claude-bridge)

[pi-claude-bridge](https://www.npmjs.com/package/pi-claude-bridge) serves each turn from its own Claude Code session and rebuilds that session from pi's history only when pi signals a rewrite (`session_tree` / `session_compact`). A tool-driven rewind skipped that signal, so the Claude Code query parked at the `navigate_tree` call kept answering with the whole pre-rewind context: the footer stayed at the old percentage because the real request did too (#79).

With `session_tree` the bridge rebuilds its session from the rewound chain on the next request.

Cache behavior on the bridge:

- **Summary turn.** The summary instruction message and its hidden re-sends (#90) are untested on history-mirroring providers.
- **First turn after the rewind.** That turn is a bridge session rebuild, which per the bridge's README usually misses the prompt cache past the system prompt. It is a one-time write of the rewound chain (tens of k) instead of re-reading the full pre-rewind context on every turn.

## Limitations

- **One private spot in pi.** `ExtensionRunner.prototype.createContext` is wrapped to reach the runner that emits `session_tree`. If pi renames it or changes what it returns, rewinds still work, but other extensions no longer hear of them: `details.historyRewriteNotified` is `false` and the person gets one notice. `scripts/pi-upstream-probe.mjs` runs daily and fails on it.

- **Anchor early in the turn.** Whatever's in `agent.state.messages` *before* the `anchor` tool call stays in the kept chain. Everything after gets summarized. Anchor at the *start* of a stage for maximum context savings.

- **Tiny rewinds are rejected by a minimum-savings floor.** A `rewind` whose measured savings falls below an internal floor (~4k tokens of apparent context freed) is refused with guidance listing the active anchors instead of executing — collapsing a near-empty segment burns a summary turn and can even grow live context once the summary and its continuation message land on the kept chain. This pairs with anchoring early: anchor at the start of a stage, then rewind only once real work has accumulated above the anchor.

- **The estimate can undercount.** The chars/4 estimate ran about 1.45× low on a live run of 15 parallel reads. The real-usage ratio corrects this only when the overflowed reply carries usage (a cut-off reply or a silent overflow). An explicit provider context-length error has none, so its ratio is 1 and a miss falls through to the second-overflow path (D8).

- **Abandoned branches grow the JSONL forever.** Each rewind preserves the abandoned subtree on disk. Session files get bigger over time even as live context shrinks. For very long autonomous runs (days), session files can hit hundreds of MB.

- **The summary costs one live turn.** The summary turn reads the whole live context (from cache) and its output tokens are billed like any turn. Each retry re-sends the same messages, so it is a cached turn too (a retry on a different model, e.g. after a pi-fallback-provider switch or a manual `/model` change, is a cold cache). A model that keeps calling tools instead of summarizing exhausts `MAX_SUMMARY_ATTEMPTS` and the rewind fails with a tool error.

- **The turn after a rewind reads the kept context from the cache (Anthropic).** That request sends the kept context (everything up to the anchor) plus the summary and the done message. Anthropic reads a cache entry only where an earlier request put a `cache_control` marker, looking back about 20 content blocks (one thinking, text, tool call or tool result block each; a pi turn is 3 to 5). pi marks the newest message of each request, so an entry exists only where an earlier request ended: an anchor a few turns back is in reach, an anchor many turns back is not, and the turn after the rewind wrote the whole kept context again (an Opus 5.5 replay: 2.5k read, 25.1k written, ~$0.11). The summary request is the one request that knows the target and still sends the whole context, so the extension puts a marker on the last block of the anchor's kept turn in that request ([#159](https://github.com/cad0p/pi-tree-navigator/issues/159)). When the anchor sits on an entry the model never gets, as `start` often does, the marker goes on the last block before it ([#175](https://github.com/cad0p/pi-tree-navigator/issues/175)). The turn after the rewind then reads it: 25.6k read, 2.1k written, with the summary request's own cost unchanged. Anthropic accepts at most 4 markers and pi uses all 4 with a Claude subscription: one on the last tool, one on each system block (the ~15-token Claude Code identity line and the prompt) and one on the newest message. The identity line's marker moves to the anchor; with an API key the anchor takes the free fourth slot. Every other request keeps pi's markers. This covers Anthropic Messages payloads only (other formats, Bedrock's `cachePoint` included, are untouched), and it never sends a fifth marker: when no slot can be freed or the anchor's block is not found, the request goes out unchanged. On a model that takes no tool changes in the middle of a chat, a session whose tool set differs from the one the anchor was sent with (MCP tools that connect after the first request) still misses once. In Pi Roam a system prompt that changed since the anchor (an update, another tool) goes out again after the rewind. The one in front stays as the summary request had it, and only the parts that changed go out, as a text right behind the summary: what is kept is still read from the cache, after a rewind to `start` too. When what is kept, the prompt included, is less than three times the change, when the tools themselves differ, or when the model takes no system message in the middle of a chat, the change goes in front instead and the kept context is paid for once. The extension checks that turn itself ([#158](https://github.com/cad0p/pi-tree-navigator/issues/158)): kept tokens = `input + cacheRead + cacheWrite`, minus the estimate of what the rewind appended, minus `cacheRead`; the cost uses the turn's own rates, like pi. The appended part is a chars/4 estimate, so a small miss can read about 1k tokens high. Above pi's 1,024-token floor it records a `navigate-tree-rewind-cache-miss` custom entry (never in context; its `anchorMarker` field says where the marker went or why it was skipped). With pi's cache-miss notices on (`notices.cacheMisses`) and a miss from 20k tokens or $0.10 (pi's own thresholds), the TUI shows it: `navigate_tree: cache miss on the turn after the rewind: 26k kept tokens re-billed (~$0.12)`. pi's own notices never report it, because pi's detector resets at every branch summary.

- **Hidden attempts stay in the TUI and on disk.** pi does not re-render on `context_edit`, so failed attempts and their blocked calls stay on screen and in the JSONL; only model context drops them. After a failure the rewind's tool-result row in the TUI and its JSONL entry still read "accepted" (the result was rendered before it was replaced); the `navigate-tree-rewind-outcome` entry and the `context_edit` entries are authoritative.

- **Settle-time endings and later extensions.** `agent_before_settle` handlers run in load order. If an extension loaded after this one sets `continue` for the run, the rewind may already have ended with `the run ended before the summary`. On pi 1.3.0, `before_agent_start` also fires for runs started by an extension's `sendMessage`, and that ends a pending rewind as aborted like a new prompt does.

- **Other extensions' `turn_end` drafts on the summary turn.** The rewind moves the branch inside its `turn_end` handler. Earlier handlers' `context_edit` drafts that target an entry the rewind abandoned are dropped (pi would otherwise reject the whole boundary list, the continuation included); a handler registered AFTER this extension that returns such a draft still makes pi discard the list, and the run ends on the summary turn with the rewind landed but unannounced.

- **Rewind-driven compaction loses the withheld output.** The model sees only the notice; it must re-run the call after the rewind if it still needs the output. Withheld results and hidden attempts still show in full in the TUI and the JSONL (pi does not re-render on `context_edit`).

- **Rewind-driven compaction: same model only.** An overflow is handled only when the failed reply's provider and model match the active model; with a virtual model selection (pi resolves the physical model internally) it is skipped and the run ends on the error, as without this extension.

- **Rewind-driven compaction on pi < 1.3.0: z.ai's overflow message.** `@earendil-works/pi-ai` before 1.3.0 does not recognize z.ai's overflow error (`prompt exceeds max length`, the CN endpoint), so that overflow is not detected and ends the run on the error, as without this extension.

- **The reserve-order warning reads pi's settings from disk.** The `session_start` warning (hint reserve below pi's `compaction.reserveTokens`), and rewind-driven compaction on a pi without `pi.getSettings`, read pi's settings from disk with the session's project trust. An SDK host that runs a session with in-memory settings, or different trust, can disagree with what they read; the disk source is also shared by sessions in one process (like the hint state).

- **Rewind-driven compaction and later extensions.** At `turn_end` and `agent_before_settle` it stands down when an earlier handler already set `continue` (e.g. a fallback provider retrying on a larger model). An extension loaded after this one that also recovers runs after the drafts were returned.

- **`codemode.mode: "only"`.** With `navigate_tree` reachable only from `codemode` scripts, a rewind is issued from a script whose first nested call is `navigate_tree` `rewind` (for example `await navigate_tree({ action: "rewind" })`). The same applies to voluntary rewinds: a script's first nested rewind is accepted whether or not a forced rewind is active. A script that makes no rewind counts as a failed forced attempt (`no rewind after 3 attempts`). Keep `navigate_tree` a direct tool (`codemode.mode: "on"`, pi's default) if you do not want rewinds to go through scripts.

- **A restart during a forced rewind** leaves the forced-rewind message in context with no gate.

- **Loading the extension wraps `ExtensionRunner.prototype.createContext` globally.** It notes which runner made each context and changes nothing else. Every session in the host pi process gets the wrapper, including sessions that never call `navigate_tree`. It is installed once, when the extension loads, and not reversible within a running pi process; restart pi to fully unload it.

- **`anchor:` and `branch:` are reserved label prefixes.** Any label written via the `/tree` view (`Shift+L` on the selected entry) or by another extension that begins with `anchor:` will be picked up by `list` and addressable by `rewind`'s `rewindTo` / `newLabel`. `branch:<newLabel>` marks the summary turn of a completed rewind; clearing or renaming it makes a restart on that branch read the rewind as unfinished. Avoid both prefixes in manually-set labels.

- **Disk-fault during `rewind` (rare).** Pi's `branchWithSummary` advances the in-memory leaf before persisting the new entry to disk. If pi's session-write fails mid-call (full disk, FS error on a persisted session), the throw surfaces from the `turn_end` handler; the summary turn is already on disk, and the rewind can be re-issued. Production risk: low (pi's session-write is robust on POSIX disk).

## Development

```bash
pnpm install
pnpm test          # helpers + dispatch / in-band rewind / session_tree
pnpm run lint      # biome check extensions/
pnpm run typecheck # tsc --noEmit
```

Tests cover `extensions/navigate-tree/helpers.ts` (pure helpers in `helpers.test.ts`), `extensions/navigate-tree/index.ts` (action dispatch, schema shape, the in-band rewind: accepted result, solo/nested guards, instruction message, frozen request, hidden re-sends, every ending and its outcome entry, rewind-driven compaction (overflow signals, withholding, forced-rewind gate and attempts, final error, either-or with pi's compaction), TUI renderers, tool-call gate, summary-turn completion, context-event projection, `session_tree` emit — in `index.test.ts`), and `extensions/navigate-tree/summary-prompt.ts` (the byte-exact r5d prompt pin and the stored-summary shape — in `summary-prompt.test.ts`). The suite is fully offline: the summary turn is simulated by appending an assistant message and firing `turn_end`. Manual e2e validation against the current pi release is recommended for any pi version bump (`session_tree` depends on `ExtensionRunner.prototype.createContext`, and the same-run continuation on pi's `turn_end` ordering).

### Live summary verification

The unit suite cannot prove that a real provider serves the summary turn from cache, that the continuation lands in the same run, or that the model's summary is scope-clean. For any change to the rewind flow, run an interactive session (tmux is fine) with the extension under test loaded (`pi -e <worktree>/extensions/navigate-tree/index.ts`, plus the provider's extension when it is one), gather some real context, and rewind to an anchor (e.g. the automatic `start`). Then check the session JSONL (`~/.pi/agent/sessions/--<cwd-slug>--/<file>.jsonl`):

1. **Cache gate** — the summary turn (the assistant entry after the `navigate-tree-summary-request` message) reports `cacheRead` ≈ the previous turn's context and a small `cacheWrite`.
2. **Same-run continuation** — the `navigate-tree-rewind` message (`status: "done"`) is followed by an assistant turn in the same run, with no user message in between, whose usage reflects the rewound context; the footer drops without a new prompt. Its `cacheRead` vs `cacheWrite` shows whether the kept context hit the cache; a `navigate-tree-rewind-cache-miss` entry right before it records a miss.
3. **Quality smoke** — `node scripts/summary-quality-check.mjs <jsonl>` checks the r5d headings/length/preamble; eyeball the printed summary for scope: branch only, pre-branch background excluded, unresolved work preserved, no continuation of the collapsed work.

## License

MIT — see [LICENSE](LICENSE).
