#!/usr/bin/env node
/**
 * idle-return-rate — measure IDLE_REWIND_RETURN_PROBABILITY (#157) from local
 * pi session files: once a session sits idle for 30 minutes or more, how often
 * does the user come back at all?
 *
 * Usage: node scripts/idle-return-rate.cjs [sessionsDir]
 *        (default: ~/.pi/agent/sessions; read only, prints a report)
 *
 * How it counts:
 * - Idle stretch: a run ends (an assistant message whose stopReason is not
 *   "toolUse") and the next message comes 30 minutes or more later.
 * - Returned: that next message is a user message, or a fork of the session
 *   starts 30 minutes or more after the stretch began.
 * - Not idle: the next message is an extension custom_message (subagent
 *   notification, heartbeat, distill). Those wakes are background work and
 *   are left out. A navigate-tree-idle-rewind message stays inside the
 *   stretch: it is what the stretch is measured for.
 * - Never returned: the session ends on an idle stretch and its last entry is
 *   more than 2 days old. Younger tails are "still open" and left out.
 * - Sessions under /tmp and /data/tmp (test fixtures) are skipped.
 *
 * The 2026-12-10 run on 623 sessions: 65.5% for root sessions with at least
 * two user messages (the shipped constant), 74.1% with five or more, 1.0%
 * for sessions with a parentSession (subagent children, forks).
 */
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const root =
  process.argv[2] ?? path.join(process.env.HOME ?? "", ".pi/agent/sessions");
const NOW = Date.now();
const HORIZON_MS = 2 * 86_400_000;
const GAP_MS = 30 * 60_000;

function sessionFiles() {
  const files = [];
  for (const dir of fs.readdirSync(root)) {
    if (dir.startsWith("--data-tmp") || dir.startsWith("--tmp")) continue;
    const full = path.join(root, dir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const f of fs.readdirSync(full)) {
      if (f.endsWith(".jsonl")) files.push(path.join(full, f));
    }
  }
  return files;
}

async function readSession(file) {
  const s = {
    file,
    parent: null,
    start: null,
    stretches: [],
    tail: null,
    assistants: 0,
    users: 0,
    lastTs: 0,
  };
  let idleAt = null;
  let idleP = 0;
  let inIdleRewind = false;
  let lastP = 0;
  const rl = readline.createInterface({
    input: fs.createReadStream(file),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  for await (const line of rl) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = Date.parse(e.timestamp);
    if (!Number.isNaN(ts)) s.lastTs = Math.max(s.lastTs, ts);
    if (e.type === "session") {
      s.parent = e.parentSession || null;
      s.start = ts;
      continue;
    }
    let kind;
    if (e.type === "message") {
      const role = e.message?.role;
      if (role === "assistant") {
        s.assistants++;
        const u = e.message.usage;
        if (u) lastP = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        if (e.message.stopReason !== "toolUse") {
          if (idleAt === null) {
            idleAt = ts;
            idleP = lastP;
          }
        } else if (!inIdleRewind) {
          idleAt = null;
        }
        continue;
      }
      if (role !== "user") continue;
      kind = "user";
      s.users++;
    } else if (e.type === "custom_message") {
      kind =
        e.customType === "navigate-tree-idle-rewind"
          ? "idle"
          : "ext:" + e.customType;
    } else {
      continue;
    }
    if (kind === "idle") {
      if (idleAt !== null) inIdleRewind = true;
      continue;
    }
    if (idleAt !== null && ts - idleAt >= GAP_MS) {
      s.stretches.push({ gap: ts - idleAt, kind, P: idleP });
    }
    idleAt = null;
    inIdleRewind = false;
  }
  if (idleAt !== null) s.tail = { at: idleAt, P: idleP };
  return s;
}

function report(sessions, filter, label) {
  let returned = 0;
  let forked = 0;
  let never = 0;
  let open = 0;
  let n = 0;
  const ext = {};
  const gaps = [];
  const bySize = { "<30k": [0, 0], "30-100k": [0, 0], ">=100k": [0, 0] };
  const size = (P) => (P < 30e3 ? "<30k" : P < 100e3 ? "30-100k" : ">=100k");
  for (const s of sessions) {
    if (!filter(s) || s.assistants === 0) continue;
    n++;
    for (const st of s.stretches) {
      if (st.kind === "user") {
        returned++;
        gaps.push(st.gap);
        bySize[size(st.P)][0]++;
      } else {
        ext[st.kind] = (ext[st.kind] || 0) + 1;
      }
    }
    if (!s.tail) continue;
    if (s.forkReturn) {
      forked++;
      bySize[size(s.tail.P)][0]++;
    } else if (NOW - s.lastTs < HORIZON_MS) {
      open++;
    } else {
      never++;
      bySize[size(s.tail.P)][1]++;
    }
  }
  gaps.sort((a, b) => a - b);
  const q = (x) =>
    gaps.length
      ? (gaps[Math.floor(x * (gaps.length - 1))] / 3_600_000).toFixed(1) + "h"
      : "-";
  const extTotal = Object.values(ext).reduce((a, b) => a + b, 0);
  const rate = (returned + forked) / (returned + forked + never);
  console.log("\n## " + label + " (sessions: " + n + ")");
  console.log(
    "returned: " + returned + " + " + forked + " via fork; never: " + never +
      "; still open (< 2 days): " + open,
  );
  console.log("return rate: " + (rate * 100).toFixed(1) + "%");
  console.log("time to return p25/p50/p75/p90: " + [0.25, 0.5, 0.75, 0.9].map(q).join(" / "));
  console.log("by prompt size [returned, never]: " + JSON.stringify(bySize));
  console.log("stretches ended by extension messages (left out): " + extTotal);
}

(async () => {
  const files = sessionFiles();
  const sessions = [];
  for (const f of files) sessions.push(await readSession(f));
  // A fork started after the stretch began is a return to the parent.
  const byPath = new Map(sessions.map((s) => [s.file, s]));
  for (const s of sessions) {
    const p = s.parent && byPath.get(s.parent);
    if (p?.tail && s.start > p.tail.at + GAP_MS) p.forkReturn = (p.forkReturn || 0) + 1;
  }
  report(sessions, (s) => !s.parent, "root");
  report(sessions, (s) => !s.parent && s.users >= 2, "root, >= 2 user messages (the shipped constant)");
  report(sessions, (s) => !s.parent && s.users >= 5, "root, >= 5 user messages");
  report(sessions, (s) => Boolean(s.parent), "with parentSession (subagent children, forks)");
  console.log("\nfiles scanned: " + files.length);
})();
