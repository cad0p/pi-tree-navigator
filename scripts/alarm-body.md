**The daily pi-upstream reflection probe failed.** Upstream pi changed one of the probed reflection points that `navigate-tree` relies on — the extension will silently degrade (or fail loudly at load) until adapted.

## What broke

Step: `STEP_PLACEHOLDER` — see the probe run for the exact FAIL line(s): RUN_URL_PLACEHOLDER

Probed against `@earendil-works/pi-coding-agent` **VERSION_PLACEHOLDER** (latest).

## What the extension needs of pi's insides

1. `ExtensionRunner.prototype.createContext` must stay a **writable prototype method** whose return value is the very `ctx` a `turn_end` handler gets, and `ExtensionRunner.prototype.emit` must send events to every extension. The extension wraps the first to find the runner and emits `session_tree` on it after a rewind (#79, #124). If that breaks, rewinds still land, but other extensions don't hear of them (`historyRewriteNotified: false`, one notice to the person): pi-napkin brings no changed notes, pi-claude-bridge keeps the pre-rewind context.
2. Turn-boundary contract (#80): the agent loop must await `finishTurn` (which awaits the extension `turn_end` dispatch, commits the returned boundary entries and honours `continue`) before draining steering messages. If that breaks, the rewind still lands but its continuation is lost or waits for the next user prompt.

`SessionManager.prototype.buildSessionContext` must exist too, and `ExtensionRunner` and `SessionManager` must stay exported.

## What to do

1. Read the probe output (run URL above) — it names the exact check that failed.
2. Inspect the corresponding pi dist source (`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js` / `pi-agent-core/dist/agent.js`) at the failing version.
3. Adapt `extensions/navigate-tree/index.ts` (and/or bump the peer floor in `package.json`) to the new shape.
4. Re-run the probe (`workflow_dispatch`) until green; add regression coverage.

## Risk window

The **shipped extension keeps running** on the last compatible pi (peer floor `>=0.87.0`); npm consumers on the NEW pi version will hit the break. No user action required beyond this issue.
