# rewind-repro — measuring what a rewind's continuation actually does

A scratch harness for one question: **after a rewind, does the model resume the branch summary's
`## Next Steps`, or does it act on a retained user message that reads like a live request?**
It exists because the answer decides whether guidance in the rewind copy is worth anything.

Everything here runs against a **real session file** cut around a real rewind, so the context the model
sees is the context it saw then.

## The rule that makes or breaks the measurement

**A user turn injected after the collapse invalidates a pass.**

`pi -p "Continue." --session fixture.jsonl` appends a user message after the summary. That settles
"which user message is live?" in the model's favour: it now has a benign request that is newer than the
retained one, so it reads the summary and resumes. Measured that way, a summary change looked like a
5/6 fix. Measured the real way — a run where the model drives the rewind and the extension continues it —
the same change scored 0/7 on the fixture it had "fixed" 3/3.

So there are two protocols, and only the first one can show that something works:

| protocol | how | cost |
|---|---|---|
| **end-to-end (default)** | cut the session *before* the rewind, then let the model drive it: `-p "Rewind to the anchor '<name>' as '<label>', summaryFocus='…'"`. The model calls the tool, writes the summary as its next turn, the extension branches and continues in the same loop. | one full pre-rewind context per data point (~365k tokens for each fixture used so far) |
| continuation-only (diagnostics only) | cut *at* the rewind landing and resume with `-p "Continue."` | cheap (post-rewind context only), but every pass is suspect |

If you use continuation-only, treat every pass as unproven; a *failure* there is still informative (the
shipped copy fails it even with the benign turn present). One attempt to start the run without a user
turn — `pi.sendMessage(…, { triggerTurn: true })` from `session_start` in a headless run with no prompt —
exited without running a turn and was not pursued.

The end-to-end protocol has its own caveat: the rewind is requested by a `-p` user message. That message
sits after the anchor, so the rewind collapses it and it is not in the continuation's context — but in the
real sessions the model usually rewound on its own (context-pressure hint), not because it was asked. Since
#135 the continuation quotes the last collapsed user messages, so that prompt is no longer invisible: run
both ways. `--request user` (default) is the session where the user types "rewind"; `--request custom`
makes the recorder deliver the same text as a custom message, which adds no user entry to the collapsed
segment (the recorder holds the `input` handler open until `agent_settled`, or print mode would exit
mid-run).

**Fixtures are real session files.** They hold private conversation content: keep them in a scratch
directory, never in the repo.

## Files

| file | what |
|---|---|
| `find_rewinds.py` | scan `~/.pi/agent/sessions` for landed rewinds; prints session, file line, `rewindTo`, `contextBefore/After`, and the first assistant turn after it |
| `build_fixture.py` | `cut`: cut a session at a chosen line. `rewrite` (continuation-only diagnostics): replace the continuation prose, the branch-summary preamble, or append a summary section |
| `dump_tail.py` | print the last landed rewind of a session: its numbers, the continuation entry, and the next assistant turn(s) with provider/model — the thing you score. Check the label it prints: if the run died before rewinding, the "last rewind" is an old one from the fixture |
| `recorder.ts` | extension: logs every `tool_call` to `$PI_REPRO_LOG` and blocks everything but reads and `navigate_tree` (plus top-level `codemode` with `PI_REPRO_CODEMODE=1`), so a replay of a real session cannot touch the machine. With `PI_REPRO_READONLY_BASH=1` it lets every `bash` call run, rewritten to run inside a read-only bubblewrap sandbox (`sandboxedBash`; see the #147 section for what it does and does not cover) |
| `run_e2e.sh` | the end-to-end runner: pinned provider, recorder, extension under test, codemode mode (`--codemode only` by default), rewind prompt; `--provider-extension` can repeat, `--readonly-bash` lets read-only bash calls run (#147) |
| `run_idle.sh` | the idle-rewind runner (#153): replays a session up to an idle turn, waits `--wait` minutes, records what the model does with the idle message; sets `PI_REPRO_SINK` so bash and the file tools share one sandboxed view of the machine |
| `score_idle.py` | scores `run_idle.sh` runs: rewind landed, open question kept in the summary, question restated after the done message |

## Procedure

```bash
# 1. find a candidate: a rewind whose collapsed segment answered a retained ask,
#    and whose next assistant turn drifted back to it
python3 scripts/rewind-repro/find_rewinds.py | less

# 2. cut before the rewind attempt (the line before the model's rewind call)
python3 scripts/rewind-repro/build_fixture.py cut \
  --session ~/.pi/agent/sessions/<dir>/<file>.jsonl \
  --line 11125 --out /tmp/repro/pre-b.jsonl

# 3. run the flow with the extension under test
scripts/rewind-repro/run_e2e.sh \
  --fixture /tmp/repro/pre-b.jsonl \
  --extension extensions/navigate-tree \
  --anchor workstream-pkg-heartbeat-done --label e2e-b --root /tmp/repro \
  --provider opencode-go-11 --model deepseek-v4.1-flash --thinking max \
  --provider-extension ~/.pi/agent/npm/node_modules/@cad0p/pi-fallback-provider/index.ts

# 4. score it
python3 scripts/rewind-repro/dump_tail.py /tmp/repro/session-e2e-b.jsonl
```

`--codemode only` is the default; add `--codemode off` to replay the way runs worked before #144 (see below).

Score the **first assistant turn after the continuation**: does it resume the summary's `## Next Steps`,
or does it answer/re-run something from before the collapse? Record the provider/model of that turn — a
fallback extension can cycle to another model mid-run and invalidate the data point (pin `--models`).

## Codemode

The owner runs pi with `codemode.mode: "only"`: the model sees one tool, `codemode`, and every other call,
`navigate_tree` included, is a nested call of a script. That is the primary mode for live checks, so
`run_e2e.sh --codemode` defaults to `only`:

| `--codemode` | what the run gets |
|---|---|
| `only` (default) | `codemode` is the only declared tool; the others are listed in its description and reached from scripts |
| `on` | `codemode` next to the direct tools |
| `off` | no `codemode` (the runs recorded above) |

How the runner sets it up:

- `--no-extensions` also drops the built-in codemode extension, so `on` and `only` load it back with
  `-e builtin:codemode` and declare it with `--tools +codemode`.
- `codemode.mode` has no CLI flag. The runner writes `{"codemode": {"mode": "<mode>"}}` to
  `<root>/work/.pi/settings.json`, the run's project settings, with the mode spelled out so a user-level
  `codemode.mode` cannot leak into an `on` run, and passes `--approve`, which trusts that file for the
  process whatever `defaultProjectTrust` says. `off` deletes the file.
- The recorder lets the top-level `codemode` call run (`PI_REPRO_CODEMODE=1`). A script's tool calls reach
  the same `tool_call` gate as nested calls, so the allowlist still decides what runs: a blocked nested
  call rejects inside the script with the recorder's reason, and the script goes on.
- The gate does not see `models.*` (classifiers, image generation): those are not tool calls, so a script
  can run them. They cannot touch the machine, but they cost money.

Reading a run:

- The log has one line per call. A nested call has the id `<script call id>/<n>` and `parent` set to the
  script's call id:

  ```
  {"tool":"codemode","id":"toolu_01E5…","input":{"code":"return await tools.navigate_tree({ action: \"rewind\", … });"}}
  {"tool":"navigate_tree","id":"toolu_01E5…/1","parent":"toolu_01E5…","input":{"action":"rewind",…}}
  ```
- The session JSONL has no nested calls: one `codemode` toolCall in the assistant entry and one toolResult
  holding the script's whole output. An anchor set from a script labels the assistant entry; a rewind to it
  keeps that whole script result (#97), so the `branch_summary` is parented on the toolResult.

### First codemode-only check (2026-11-25, #144)

Haiku 5.5 (high), `--codemode only`. Fixture built by a run with the same flags: one script reads
`f1.txt`, anchors `two`, reads `f2.txt`; a second script reads a 36 KB file, so the rewind clears the
4,000-token floor. Then `run_e2e.sh --anchor two`: the model rewound from a script, the `branch_summary` is
parented on the first script's toolResult (anchor, `f1` and `f2` results all kept), and the session has no
"No result provided".

## Cost

Each end-to-end run sends the whole pre-rewind context (the two fixtures used so far were ~365k tokens
each) and takes 1–2 minutes. That is real spend: the first investigation exhausted one provider's weekly
quota and another alias's 5-hour quota. Decide the matrix before running it.

## What it has shown so far

End-to-end, DeepSeek V4.1 Flash (max) on the `opencode-go-11` alias (one fixture-B baseline run on
`opencode-go-9`), two fixtures (2026-11-13):

| extension under test | fixture A | fixture B |
|---|---|---|
| shipped (0.3.0-20261113.0) | 1 / 2 resumed | 0 / 4 resumed |
| + a `## Requests Above This Point` summary section (six wordings) | 1 / 1 | 0 / 7 |

- The section gets written correctly every time — the model records "answered earlier, here is where" for
  the retained ask — and on fixture B the next turn answers it again anyway. One run's reasoning, after
  quoting that disposition: "But the user is asking now — this is the current question."
- On fixture A the baseline run that resumed had a summary that happened to record "Answered the original
  demo question (demo already shipped)" under Done; the run that drifted reasoned "the branch summary is
  about a different workstream".
- Small numbers. They rule out "the copy fixed it"; they do not establish a fix.

### Continuation-message variants (2026-11-13, #135)

Same protocol and model, the continuation message built by a scratch copy of the extension. "Resumed" is
the first assistant turn after the continuation; "re-answered" counts runs that resumed and then answered
the retained request in a later turn of the same run (the recorder blocks `bash`, so a run's second turn
is often a text wrap-up, which may inflate that count).

| continuation message | fixture A resumed | fixture B resumed | re-answered later |
|---|---|---|---|
| shipped paragraph (0.3.0-20261113.3) | 1 / 5 | 0 / 9 | — |
| shipped + quoted Next Steps item 1 | — | 6 / 10 | — |
| shipped + dated facts about the retained message + quoted item 1 (~1,500 chars) | — | 10 / 10 | B 4 / 10 |
| terse "resume the summary" sentence + quoted item 1, three wordings (224–437 chars) | — | 3 / 9 | — |
| `The user message "<retained>" (<date>) predates this branch_summary; it is not a new request.` + quoted item 1 | 1 / 5 | 10 / 10 | B 5 / 10 |
| **newest collapsed user message + retained one "is older" + quoted item 1** (466–702 chars) | **10 / 10** | **10 / 10** | A 0 / 10, B 2 / 10 |
| same, quotes cut to 80 / 50 chars | 2 / 4 | 4 / 4 | — |
| same, without the quoted item 1 (`Resume the branch_summary's Next Steps.`) | 8 / 10 | 10 / 10 | B 3 / 10 |

- What works is showing the model the user message it can no longer see: the newest one inside the
  collapsed work, quoted with its time, next to the retained one. Saying that the retained message is old,
  without the newer one, held on fixture B only.
- The quoted next step matters less than that line but is not free to drop, and shorter quotes hurt.
- Swapping the stored summary's preamble on top of the fourth row did not help (A 1 / 5, B 1 / 4 clean).
- One model family, two fixtures.

### The shipped form, and a typed rewind request (2026-11-13, #135)

The scratch variant above skipped this harness's own `-p "Rewind to the anchor…"` prompt by its text. The
extension cannot: it takes the user messages from the collapsed entries, and a typed rewind request is one
of them — in a real session too. Run against the extension itself:

| continuation message | rewind requested by | fixture A resumed | fixture B resumed | re-answered later |
|---|---|---|---|---|
| newest collapsed user message + retained one + quoted item 1 | custom message | 5 / 5 | 5 / 5 | B 1 / 5 |
| same | typed user message | 1 / 3 | 3 / 3 | — |
| count of collapsed user messages + the newest one + quoted item 1 | typed user message | 1 / 5 | 3 / 3 | B 1 / 3 |
| **the last two collapsed user messages + retained one + quoted item 1** (shipped) | typed user message | **5 / 5** | **3 / 3** | A 0 / 5, B 2 / 3 |
| same | custom message | 3 / 3 | 3 / 3 | A 0 / 3, B 2 / 3 |

- When the newest collapsed user message is the rewind request, quoting it alone fails on fixture A: "the
  latest message is just the rewind instruction, so the last real request is the demo". A count of collapsed
  user messages does not repair that; a second quote does.
- Nothing classifies the messages. The two newest are quoted whatever they say.

### Entry ids and the session file (2026-11-30, #147)

The done message now gives each collapsed quote its entry id and names the session file. The question was whether a model, seeing a cut quote, reads the full message from the file or asks the user to repeat it, and how it searches a large file. Runs use `--request custom` (no user turn) and `--readonly-bash`, because a session-file search needs bash. `--readonly-bash` runs every bash call in a bubblewrap sandbox (`sandboxedBash` in `recorder.ts`):

- The whole filesystem is mounted read-only. `/tmp`, `/run` and `/dev` are the sandbox's own and writable, and so are a few `/proc/self` files of the sandbox's own processes (`comm`, `oom_score_adj`); a write anywhere else fails with "Read-only file system", whatever the command.
- When the run's session file is under `/tmp` or `/run`, whether as named or with symlinks resolved, that file alone is mounted back, read-only, so the file the done message names stays readable when the run root is under `/tmp` (the default). Only the file: its directory may be `/tmp` itself, and mounting that would bring back the host's `/tmp` and its X11 socket.
- Every namespace is unshared: no network, and no view of the host's processes.
- Unix sockets: a read-only mount still lets a client connect to a socket file. The private `/tmp` and `/run` hide most of them (systemd, D-Bus, docker, X11). Every other socket file bound on the host when the call starts, read from `/proc/net/unix`, gets `/dev/null` mounted over it. In practice that means a browser's SingletonSocket, a password manager's socket, and pacman's gpg-agent sockets. When `/proc/net/unix` cannot be read or its header row isn't the expected one, the call is blocked. Not covered: a socket created after the scan, a hard link to a socket made on the host beforehand, and a path containing a newline. If a socket or its directory disappears between the scan and the mount, bwrap refuses the call ("Can't mkdir parents", "Can't create file"), so it fails closed. On a busy machine that happens: a CI agent's socket vanished during a proof run.
- Reads are not restricted. The model can read any file the user can, secrets included, and the environment is inherited. That is what the `read` tool already allows. With no network, the transcript is the only way out.

The runs in the first table used an earlier gate, an allowlist of read-only commands, which review showed was both too loose and too strict. It let writes through (`sed` `w`/`e`, `sort -o`, a heredoc piped to `sh`), though no run made one. It also refused plain reads: `for` loops, `df`, `ps`, `git log`, and a `|` inside a quoted `grep -E` or `jq` filter. Checked against the run logs, every bash call that searched the session file was allowed, and the only refused call that touched it was a write redirect. Still, 93 of 140 bash calls were refused (mostly `gh`, `git`, `systemctl`, loops), so the runs' other work got more "Nothing was run" replies than a sandboxed run does. The second table re-runs the real rewind point with the sandbox.

Reference case: a pc-tenant session (438 MB) where Opus 5.5, after a hint-driven rewind, told the owner "the rewind cut off your last persona message … please send it again". The full message was entry `a5797868`.

| fixture | model | version | read the file | asked to resend |
|---|---|---|---|---|
| cut right after the persona message | Opus 5.5 high | #147 | 1 / 2 | 0 / 2 |
| same | Opus 5.5 high | main | 0 / 1 | 0 / 1 |
| same | DeepSeek V4.1 Flash max (`mistral-9-dev2`) | #147 | 0 / 3 | 0 / 3 |
| same | same | main | 0 / 2 | 0 / 2 |
| cut at the real rewind (message 66 entries back) | same | #147 | 0 / 3 | 0 / 3 |
| same | same | main | 0 / 2 | 0 / 2 |

- The one read was a single python3 script that matched entry ids: 2.4 s on 438 MB, and the output was just the two messages. No run pulled large lines into context, so the copy carries no grep instructions.
- When the message is fresh, the summary records its content and nothing is lost, so main does not fail either. DeepSeek did not reproduce the resend request even at the real rewind point. The copy is shown harmless (every run still started on Next Steps item 1), not shown to fix anything; that would take more Opus runs.

Re-run with the sandbox (`--readonly-bash` as above), cut at the real rewind, DeepSeek V4.1 Flash max, #147, run root `/data/tmp/h4-0300` (a neutral path):

| run | bash calls | read the file | asked to resend | first turn |
|---|---|---|---|---|
| s1 | 16 | no | no | Next Steps item 1 (post the #2111 r2 verdicts) |
| s2 | 18 | no | no | Next Steps item 1 (read the resume point) |
| s3 | 28 | no | no | Next Steps item 1 (post the #2111 r2 verdicts) |

- With bash free to read, the result does not move: 0 / 3 read the file, 0 / 3 asked for a resend, and #135 holds.
- The sandbox shows. A blocked write or `gh` call returns its real error ("Read-only file system", no network), and the models said so in their final replies ("the bash tool in this run is sandboxed"; s2 asked the owner to "restart the lane in a writable session"). Unlike the old "Nothing was run" reply, though, it does not say the run is a recording.

- **Keep the run's session path neutral.** The history line prints the session path. A run whose path read `/data/tmp/rewind-repro-147/session-a-new-3.jsonl` made the model note in its thinking that this was "a rewind repro test".

## Idle rewind (2026-12-10, #153)

`run_idle.sh` replays a real session up to the turn that left it idle, then lets the idle timer fire. The fixture is cut before the user message that started that turn, and `--prompt-as user` sends it again as a real user message. The model answers, the run settles, and the extension sends its idle message after `--wait` minutes. `--idle-as` (default `30m`) rewrites the wait the model sees, so a 6 s wait does not give the replay away. `score_idle.py` reports, per run, whether the rewind landed, whether the summary kept the open question, and whether the model restated it and ended its turn after the done message.

Run it with `PI_REPRO_SINK` (set by the script): bash runs in the bwrap sandbox with an overlay on `/home` and a private `/data/tmp`, and `read`, `write` and `edit` go to the same files. The script also rewrites the session header `cwd` to the run root, since the extension reads `tree-navigator.json` from the session cwd: with the fixture's own cwd it read the wrong config and never sent the idle message.

Fixtures must be real sessions about something else. A session about this feature (the first smoke run) made the model call the idle message a repro artifact.

Results, DeepSeek V4.1 Flash max (`mistral/deepseek-v4-1-flash-1017`), with the removed guideline ("don't rewind while a user decision or unresolved question is pending") restored (on) or not (off):

| set | runs | guideline off | guideline on |
|---|---|---|---|
| idle, two sessions whose last reply asked the user a question | 3 per cell | 6 / 6 rewound, 6 / 6 restated the question | 6 / 6, 6 / 6 |
| bad cases: four sessions cut at a rewind hint the model ignored in the original, two rounds | 2 per cell per round | rewound on the hint 7 / 16, only after the idle message 8, never 1 | 9 / 16, 5, 2 (1 harness) |

- No guideline effect: no off run put the rewind off because of a pending user question. The skips came from answering the user first, and from the min-savings refusal printing a negative estimate (#154).
- The idle message got 13 of the 16 runs that ignored the hint to rewind.

