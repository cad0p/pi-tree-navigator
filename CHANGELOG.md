# Changelog

All notable changes to this project will be documented in this file.

## [calver-released]

<!-- USER-EDITABLE SECTION START -->
<!-- Add your curated release notes here. -->
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(roam)* Double Escape set to "fork", and /fork, open the list of your own messages (closes #213)

### 💼 Other

- A page that writes needs a way for an agent to offer the same (closes #246)

### ⚙️ Miscellaneous Tasks

- A new build starts pi-config's own-packages run (closes #227)


## [0.4.0] - 2026-12-29

<!-- USER-EDITABLE SECTION START -->
**New: it's also a Pi Roam plugin.** `pi-roam plugin install npm:@cad0p/pi-tree-navigator`. The agent gets `navigate_tree` there, and you get pi's `/tree` as a side pane (double Escape).

**What you must know if you come from 0.3.0:**

- **The agent may rewind by itself when you're away.** After about 30 minutes without work, and only when it should save at least $0.01, it's asked to rewind while its prompt cache is still warm. That is one turn you didn't ask for. To turn it off: `"idleRewindAfterBackgroundWait": false` in `tree-navigator.json`. Models without a price never do it.
- **At most 10 anchors on a branch.** More are refused until the agent rewinds. `maxAnchors` changes the number.
- **The first anchor, `start`, is now at your first message**, not at the second turn. `"anchorStartAfterTurns": 2` brings the old place back.
- **If you use `rewindHintReserveTokens`:** turn pi's own compaction off (`"compaction": { "enabled": false }` in `settings.json`). With both on, the hint stays off and an error says so. With compaction off, a full context now makes the agent rewind instead of ending its run.
- **A rewind must be the only tool call in its message.** Otherwise it's refused and the agent is told why. Labels that start with `branch:` are now the extension's own.

Also new: the extension's text in the system prompt no longer pushes out what other extensions add there. pi 0.87 and Node 22.19 stay the oldest that work.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(rewind)* Summary instruction as a custom message, failed attempts re-sent (closes #90, closes #82)
- *(rewind)* Rewind-driven compaction — force a rewind on context overflow (closes #101)
- *(anchor)* Automatic start anchor at the first user prompt by default (closes #116, closes #104)
- *(anchor)* Cap the active branch at maxAnchors (default 10) (closes #141)
- *(hint)* Resolve modelOverrides through pi-fallback-provider alias providers (closes #151)
- *(idle-rewind)* Ask for a rewind after maxBackgroundWait idle, while the prompt cache is warm (closes #153)
- *(idle-rewind)* Fire only when the expected savings pay for the rewind, like pi's cache warming (closes #157)
- The rewinds run in Pi Roam and bb too, from one shared core (closes #176) ([#178](https://github.com/cad0p/pi-tree-navigator/pull/178))

### 🐛 Bug Fixes

- *(rewind)* Give the forced summary turn real output room (closes #107)
- *(rewind)* The withhold walk is bounded by the projection, not by an entry type (closes #112)
- *(rewind)* The hint copy carries the percentage only (closes #114)
- *(tests)* Inject an env lookup so only the binding test touches the real kill switch (closes #118)
- *(rewind)* The nested refusal states the solo rule, with no codemode wording (closes #120)
- *(rewind)* The continuation prose says the summary represents the current state (closes #125)
- *(rewind)* The done copy resumes the summary and forbids continuing previous state (closes #127)
- *(rewind)* The done copy says continuing, with no blanket prohibition on user messages (closes #131)
- *(rewind)* Restore the #127 done copy — #132 was an agent error (closes #133)
- *(rewind)* The done message quotes the latest collapsed user messages and the next step (closes #135)
- *(rewind-hint)* A landed rewind re-arms the crossing (closes #137)
- *(estimate)* Anchor estimates use the real count of a reply below the anchor (closes #138)
- *(rewind)* Keep the anchor's whole turn so its calls keep their results (closes #97)
- *(rewind)* The done message gives each quoted user message's entry id and names the session file (closes #147)
- *(rewind)* Never record the raw leaf as the rewind's turn, never orphan its tool result (closes #149)
- *(rewind)* Min-savings estimate never negative across tokenizers; refusal offers keep working only when no anchor clears (closes #154)
- *(rewind)* Report the cache miss on the first turn after a rewind (closes #158)
- *(rewind)* Mark the anchor in the summary request so the turn after the rewind hits the cache (closes #159)
- *(idle-rewind)* Render the idle note dim like pi's info status, not as a warning (closes #163)
- *(mandate)* Set the anchor mandate as a system prompt section, not a forced prompt (closes #165) ([#166](https://github.com/cad0p/pi-tree-navigator/pull/166))
- *(mandate)* Name the system prompt section tree_navigator, after the extension (closes #167) ([#168](https://github.com/cad0p/pi-tree-navigator/pull/168))
- *(rewind)* Cancel the pending rewind when another call runs after it (closes #169)
- *(idle-rewind)* Lower the expected-savings floor to $0.01, so cheap models fire too (closes #171)
- *(idle-rewind)* Ask for a low-context anchor, priced by the cache miss on the user's return (closes #173) ([#174](https://github.com/cad0p/pi-tree-navigator/pull/174))
- *(idle-rewind)* Read pi's own cacheWarming default for the cold-cache warning (closes #179)

### 💼 Other

- List and load the Pi Roam pc.navigate plugin from the package root (closes #200)

### ⚙️ Miscellaneous Tasks

- *(scripts)* Rewind-repro harness — replay a real rewind end-to-end (closes #129)
- *(rewind-repro)* Run live checks in codemode-only mode (closes #144)


## [0.3.0] - 2026-10-15

<!-- USER-EDITABLE SECTION START -->
- **In-band rewind summaries** ([#80](https://github.com/cad0p/pi-tree-navigator/issues/80)): the live model writes the summary as its next turn, so it comes from the prompt cache on every provider, pi-claude-bridge included. This replaces 0.2.0's separate summary request, and the tree moves once the summary turn ends. After a rewind, `session_tree` is emitted so history-mirroring providers rebuild from the rewound chain ([#79](https://github.com/cad0p/pi-tree-navigator/issues/79)).
- **Rewind hint** ([#44](https://github.com/cad0p/pi-tree-navigator/issues/44), [#84](https://github.com/cad0p/pi-tree-navigator/issues/84)): an opt-in nudge to persist work and rewind once `rewindHintReserveTokens` tokens are left in the window. The reserve is an absolute budget, like pi's `compaction.reserveTokens`, so it means the same on a 100k and a 1M window. The nudge names every active anchor with its context %. It stays off unless configured.
- **Per-model reserve** ([#86](https://github.com/cad0p/pi-tree-navigator/issues/86)): `modelOverrides["<provider>/<modelId>"].rewindHintReserveTokens`, keyed like pi's `compaction.modelOverrides`. An entry can set `"off"` to disable the hint for that model only.
- **Automatic `anchor:start`** ([#55](https://github.com/cad0p/pi-tree-navigator/issues/55)): every session leg gets a low-floor fallback rewind target (`anchorStartAfterTurns`, default 2).
- **Breaking:** the rewind params `labelStart`/`labelEnd` are now `rewindTo`/`newLabel` ([#43](https://github.com/cad0p/pi-tree-navigator/issues/43)). The prerelease-only `rewindHintAtPercent` key from `@next` builds is ignored with a warning; migrate to `rewindHintReserveTokens` (e.g. `"90"` on a 1M window → `100000`).
- **pi 1.x compatibility** ([#61](https://github.com/cad0p/pi-tree-navigator/issues/61), [#65](https://github.com/cad0p/pi-tree-navigator/issues/65), [#25](https://github.com/cad0p/pi-tree-navigator/issues/25)).
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(rewind)* Rename params labelStart/labelEnd to rewindTo/newLabel (closes #43)
- *(rewind)* Context-pressure rewind hint (config-gated, default off) (closes #44) (closes #42)
- *(anchor)* Automatic low-floor anchor:start (closes #55)
- *(rewind)* In-band summary + session_tree emit (closes #79, closes #80, closes #28)
- *(hint)* Absolute rewindHintReserveTokens + name the anchors in the hint (closes #84)
- *(hint)* Per-model rewindHintReserveTokens via modelOverrides (closes #86)

### 🐛 Bug Fixes

- *(hint)* Guard the rewind-hint fallback + hoist LABEL_PREFIX + TUI-proof docs rule (closes #48)
- *(guidance)* Rewind to the oldest appropriate anchor (closes #51)
- *(hint)* Keep the tool-active gate per-session (closes #58)
- *(compat)* Pi 1.0.0 — replace the removed estimateContextTokens import, make anchor atomic (closes #61)
- *(cache)* Mirror the forced-prompt head in rewind summaries — pi 1.0.0 cache miss (closes #65)
- *(probe)* Un-stale the three pi 1.x checks — stub, systemPrompt getter, message_end shape (closes #25)
- *(rewind)* Resume the latest branch's work in the rewind nudge (closes #71)
- *(rewind)* Name the newest branch_summary as current (closes #73)
- *(rewind)* Do not re-answer retained user messages (closes #76)
- *(rewind)* Capture the final transformed live request for summaries (closes #75)

### 📚 Documentation

- AGENTS.md — pinned base text (drop Goldmine variant) (closes #53) ([#54](https://github.com/cad0p/pi-tree-navigator/pull/54))

### ⚙️ Miscellaneous Tasks

- *(ci)* Drop macos-latest from the PR test matrix (closes #57)


## [0.2.0] - 2026-09-15

<!-- USER-EDITABLE SECTION START -->
- **Cache-hit rewind summaries** ([#33](https://github.com/cad0p/pi-tree-navigator/issues/33)) — summary requests now mirror the live prompt prefix and ride the same prompt cache: ~98–99% cache-served (~20–24k tokens read, a few hundred fresh) instead of a cold re-bill (~77k tokens / $0.0075 → ~$0.0004 warm). No fork or patched host needed.
- **Correctness first** — evidence-losing segments (compaction-crossing, dropped branch evidence) still re-bill cold; `PI_NAVIGATE_TREE_SUMMARY_CACHE=0` opts out; misses ≥20k tokens / ≥$0.10 show a gated TUI notice (hits silent); numbers always in `details.summaryCache`.
- **Batched rewinds refused** ([#37](https://github.com/cad0p/pi-tree-navigator/issues/37)) — `rewind` sharing an assistant batch with sibling tool calls is refused before any mutation; re-issue it solo.
- **Refusals render as failures** ([#40](https://github.com/cad0p/pi-tree-navigator/issues/40)) — red error row + `isError: true` in the transcript (the returned flag was ignored; promoted via the public `tool_result` event).
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(navigate-tree)* Preserve prompt-cache prefix on rewind summaries (closes #33)

### 🐛 Bug Fixes

- *(rewind)* Refuse sibling-batched rewinds — rewind must be the only tool call in its batch (closes #37)
- *(rewind)* Surface refusals as failed tool calls (closes #40)


## [0.1.3] - 2026-09-14

<!-- USER-EDITABLE SECTION START -->
Last version before adopting the branch summarization cache hit mechanism to save everyone money -> https://github.com/earendil-works/pi/issues/9411
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(ci)* Daily pi-upstream reflection probe (closes #17)
- *(guidelines)* Steer agents to anchor early at context-gathered (closes #29)
- Mandate anchoring via before_agent_start system prompt (closes #31)

### 🐛 Bug Fixes

- *(rewind)* Reject degenerate rewinds below a min-savings floor (closes #21, closes #20)
- *(rewind)* Inject opencode session headers for summarization (closes #26)

### ⚙️ Miscellaneous Tasks

- *(tooldef)* Trim navigate_tree tool definition (~848 → ~470 tok/request) (closes #22)


## [0.1.2] - 2026-08-20

<!-- USER-EDITABLE SECTION START -->
Patch release: fixes rewind summarization for custom-api providers and eliminates 3 of the 5 reflection points via public APIs.

**Rewind summarization for custom providers (#13):** `rewind` failed with `No API provider registered for api: <custom-id>` for any provider registered via `pi.registerProvider(name, { api: <custom-id>, streamSimple })` (e.g. pi-commandcode-provider 0.5.x with `api: "commandcode-custom"`). The summarizer now routes through the composed provider's `streamSimple`, obtained via the public `ctx.modelRegistry.getProvider(providerId)` API (pi ≥0.81.0) — the same routing pi's own `branchWithSummary` uses. Peer floor bumped to `>=0.81.0`; `null` header-deletion markers stripped (pi 0.84+ `ProviderHeaders`).

**Reflection surface five → two (#14):** the per-turn in-loop context refresh no longer reads `agent.state.systemPrompt` / `agent.state.tools` or wraps `agent.prepareNextTurnWithContext` / `agent.prepareNextTurn`. Instead a `pi.on("context")` handler (the public `context` extension event, fired via `Agent.transformContext` before every LLM call) returns the session-tree projection `sessionManager.buildContextEntries().flatMap(sessionEntryToContextMessages)`. Pi's own `_installAgentNextTurnRefresh` keeps systemPrompt/tools/model/thinkingLevel fresh per turn. Remaining reflection points: `AgentSession.prototype.prompt` (session capture) and `agent.state.messages` (post-rewind refresh so the next prompt snapshots the rewound chain) — neither is eliminable via public APIs.

Verified live on pi 0.84.2 (tmux TUI, commandcode provider): a 580KB file read (22.6% of 400k) rewound mid-loop to 1.0% of 400k with the very next LLM call at the rewound cache prefix (cacheRead 90,368 → 2,944). 125 tests pass; CI green.
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(rewind)* Route summarization through provider streamSimple (public API) (closes #13)

### 🚜 Refactor

- Eliminate 3 of 5 reflection points via public context event (closes #14)

### 📚 Documentation

- Update reflection field count/versions and dev commands for v0.1.1 reality ([#9](https://github.com/cad0p/pi-tree-navigator/pull/9))
- Port AGENTS.md bootstrap instructions from pi-napkin ([#11](https://github.com/cad0p/pi-tree-navigator/pull/11))


## [0.1.1] - 2026-07-31

<!-- USER-EDITABLE SECTION START -->
Patch release: restores the mid-loop context refresh on pi ≥0.80.3. No behavior change on pi ≤0.80.2.

**The bug (pi ≥0.80.3):** pi 0.80.3 added `AgentSession._installAgentNextTurnRefresh()`, which installs pi's own `agent.prepareNextTurnWithContext` in the constructor, and pi-agent-core's `Agent.createLoopConfig` now prefers that field over `agent.prepareNextTurn`. Since this extension only wrapped `prepareNextTurn`, its mid-loop context replacement was dead code: after a `rewind`, the branch summary landed correctly, but every remaining turn of the same loop still sent the full pre-rewind context to the API, and the footer's context-% re-anchored on that stale usage (jumping back up right after the rewind). Rewinds only actually saved context on the *next* user prompt.

**The fix:** `installPrepareNextTurn` now wraps both hook fields with the same marker/`__prior` chaining discipline. On pi ≥0.80.3 the `prepareNextTurnWithContext` wrapper chains pi's own (keeping its per-turn `systemPrompt`/`tools`/`model`/`thinkingLevel` refreshes) and overrides only `messages`; on pi ≤0.80.2 the new field is never read and `prepareNextTurn` does the work as before.

Verified live on pi 0.83.0 (persisted session): after a rewind at 31.5% context, the footer stays at ~1.6% for the rest of the loop (previously bounced back to ~33.5%), and the post-rewind API call goes out with ~3.7k tokens instead of ~80.5k.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Discriminated-union schema makes summaryFocus required at the wire level ([#1](https://github.com/cad0p/pi-tree-navigator/pull/1))

### 🐛 Bug Fixes

- Revert discriminated-union parameters — Kiro rejects non-object root schemas ([#2](https://github.com/cad0p/pi-tree-navigator/pull/2))
- Wrap prepareNextTurnWithContext — in-loop context refresh dead since pi 0.80.3 ([#8](https://github.com/cad0p/pi-tree-navigator/pull/8))

### 🚜 Refactor

- Nest extension under extensions/navigate-tree/ per pi-napkin convention

### 📚 Documentation

- Promote npm install and publishing ([#4](https://github.com/cad0p/pi-tree-navigator/pull/4))

### ⚙️ Miscellaneous Tasks

- Release-grade cleanup for v0.1.0 ([#3](https://github.com/cad0p/pi-tree-navigator/pull/3))
- Switch from bun to node + pnpm for local dev and CI ([#6](https://github.com/cad0p/pi-tree-navigator/pull/6))


## [0.1.0] - 2026-05-25

<!-- USER-EDITABLE SECTION START -->

Initial release.

`navigate_tree` is an agent-callable pi tool with three actions:

- `anchor` — label the current point in the conversation as a milestone.
- `rewind` — collapse work between an anchor and the current leaf into a model-generated `branch_summary`, freeing context.
- `list` — show all anchors on the active branch with cumulative context %.

Designed for long autonomous sessions where the agent itself decides when to summarize. Survives mid-loop rewinds (the next assistant turn within the same `prompt()` call sees the reduced context) and produces structurally valid Anthropic chains by injecting a synthetic `tool_use` to pair with the rewind's `tool_result`.

User-visible specifics worth knowing on day one:

- Anchor names are kebab-case (lowercase alphanumeric segments separated by single hyphens; max 40 chars). Re-anchoring with a name already on the active branch moves the prior label to the new leaf rather than duplicating it; the same move-on-collision applies to `rewind`'s `labelEnd`.
- `rewind` requires a `summaryFocus` of ≥20 chars after trim; the rejection message lists what the focus should preserve so the agent can self-correct without user intervention.
- The `branch_summary` boilerplate strip in `list` hints is sentinel-anchored — a user-authored doc whose first H2 happens to be `## Goal` is preserved untouched.
- If the `AgentSession.prototype` patch isn't installed (typically only after a pi internals shape change), `list` and `rewind` surface a `⚠ reflection bootstrap missing` warning. The hint suggests `/reload` first (lighter — re-runs the prototype patch on the current process) and `Restart pi` as the heavier-handed alternative.

<!-- USER-EDITABLE SECTION END -->
