# codemode-order-probe — is a codemode rewind+sibling a race?

One question, one answer: a turn whose calls include a `navigate_tree` `rewind`
and another call — is the rewind refused by the solo rule (#37), does the other
call get swallowed by the pending-summary gate, or does the rewind get cancelled
so both resolve (#169)?

It exists because the answer decides whether the solo rule covers codemode
scripts at all: **dispatch order decides, not interleaving** — a call issued
after the rewind is invisible to the gate, and before #169 it was silently
blocked.

## Why not one of the other harnesses

| script | what it does | why it cannot answer this |
|---|---|---|
| `scripts/pi-upstream-probe.mjs` | checks pi's reflection surface | never runs a tool |
| `scripts/rewind-repro/` | replays real sessions with a real model (`pi -p`) | a model drives the script; the question is about order, not intent |
| `extensions/navigate-tree/index.test.ts` | fires `tool_call` events by hand | the gate order is *given* by the test, which is the thing under test |

So this probe drives pi's real runtime without a model: `createAgentSession` +
the real `codemode` tool, invoked through
`session.extensionRunner.createToolContext(...)`. The nested calls go through the
real QuickJS worker over the real postMessage path, into the real
`NestedToolCallRunner`, and past the extension's real `tool_call` gate. The
probe then persists the assistant and tool-result messages and dispatches the
real `turn_end` boundary via `session.extensionRunner.emitBoundary(...)` — the
same call pi's `finishTurn` makes — and reports the drafts it returns, i.e. what
the model will see.

Only the conversation is synthetic: an in-memory session seeded with
`anchor:start` and ~20k tokens after it, so the rewind clears the min-savings
floor.

The probe extension registers **first**, because a blocking handler
short-circuits the chain: a logger registered after `navigate_tree` would miss
exactly the gates it is meant to record.

## Run

```bash
node scripts/codemode-order-probe/run.mjs                 # every mode, 10 runs each
node scripts/codemode-order-probe/run.mjs --runs 20 --mode parallel
```

Modes: `parallel` (`Promise.allSettled([rewind, read])`), `sequential`
(`await rewind; await read`), `sibling-first` (`await read; await rewind`),
`parallel-sibling-first` (`Promise.allSettled([read, rewind])`). It uses the
repo's devDependency pi (currently 1.3.0) and prints that version.

## Result

**Before #169** (commit 6243359), 6 runs per mode:

| script | rewind | sibling | turn boundary |
|---|---|---|---|
| `parallel` | accepted | **blocked** | summary requested |
| `sequential` | accepted | **blocked** | summary requested |
| `sibling-first` | refused (solo) | ran | no ending |
| `parallel-sibling-first` | refused (solo) | ran | no ending |

**After #169**, 6 runs per mode:

| script | rewind | sibling | turn boundary |
|---|---|---|---|
| `parallel` | accepted, then cancelled | **ran** | ended: *another tool call ran after the rewind* |
| `sequential` | accepted, then cancelled | **ran** | ended: *another tool call ran after the rewind* |
| `sibling-first` | refused (solo) | ran | no ending |
| `parallel-sibling-first` | refused (solo) | ran | no ending |

Earlier runs on pi 1.10.0 (44 of `parallel`, 17 of the sibling-first shapes,
including 15 with six busy CPU hogs) produced the same verdicts as the "before"
table: zero flips. **It is not a race.**

## Why order decides

The counter the rewind checks (`nestedCallCounts`) is incremented in the
`tool_call` gate and read synchronously at the top of `execute`, and a nested
call's gate and `execute` are adjacent in one `runToolCall` continuation
(`beforeToolCall` → `execute`) — so a call's own gate and its counter read form a
critical section. A call dispatched *later* is the next worker message and cannot
inflate the count for a rewind that ran earlier. The queue hop that
`navigate_tree`'s `executionMode: "sequential"` adds does not change that: the
sibling's dispatch is a later host task, not a pending microtask.
