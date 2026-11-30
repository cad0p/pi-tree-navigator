import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";

/**
 * rewind-repro recorder: logs every tool call to $PI_REPRO_LOG and blocks the
 * ones that would touch the machine, so replaying a real session cannot create
 * worktrees, start containers, push, or gate. Reads stay live.
 *
 * `navigate_tree` stays live too: the end-to-end protocol needs the model to
 * drive a real rewind.
 *
 * PI_REPRO_CODEMODE=1 (run_e2e.sh --codemode on|only) also lets the top-level
 * `codemode` call run. Its script's tool calls reach this same gate as nested
 * calls, with `parentToolCallId` set to the script's call, so the allowlist
 * still decides what runs; the log line carries that id as `parent`. A nested
 * `codemode` call is blocked (pi refuses it anyway). The gate does not see
 * `models.*` (classifiers, image generation): they are not tool calls, so a
 * script can run them. They cannot touch the machine, but they can cost money.
 */
/**
 * PI_REPRO_READONLY_BASH=1 (run_e2e.sh --readonly-bash, #147): let a bash
 * call run when every command in it only reads, so a run can measure how the
 * model searches its session file. Pipes, `&&`, `||` and `;` are allowed
 * between commands; any write redirection, command substitution, background
 * job or loop blocks the whole call. python3 runs only when its code names
 * none of the write or process calls below.
 */
const READONLY_COMMANDS = new Set([
  "grep",
  "rg",
  "jq",
  "head",
  "tail",
  "wc",
  "cut",
  "sort",
  "uniq",
  "tr",
  "cat",
  "ls",
  "echo",
  "printf",
  "date",
  "cd",
  "sed",
  "python3",
]);
const PYTHON_DENY =
  /\b(?:os|subprocess|shutil|socket|pathlib)\b|\.write|\bremove|\bunlink|\bexec\(|\beval\(|__import__|open\([^)]*,\s*["'][wax+]/;

export function readonlyBash(command: string): boolean {
  // Drop the harmless redirections, then refuse anything that writes or
  // runs something the parser below cannot see.
  const cmd = command
    .replace(/\s2>\s*\/dev\/null/g, " ")
    .replace(/\s2>&1/g, " ");
  // Substitution runs even inside an unquoted heredoc body: check it all.
  if (/`|\$\(|<\(/.test(cmd)) return false;
  if (/\bpython3\b/.test(cmd) && PYTHON_DENY.test(cmd)) return false;
  // A heredoc body is python's code, not commands: the shell checks below
  // look only at what comes before it.
  const head = cmd.split(/<<-?\s*['"]?\w+['"]?/)[0];
  if (/>|(^|[^&])&($|[^&])/.test(head)) return false;
  if (/\b(?:for|while|until|do|done|xargs|tee|eval|exec)\b/.test(head)) {
    return false;
  }
  if (/\bsed\b[^|;&]*\s-[a-zA-Z]*i/.test(head)) return false;
  for (const segment of head.split(/\|\||&&|[|;\n]/)) {
    const words = segment.trim().split(/\s+/);
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      words.shift();
    }
    if (words.length === 0 || words[0] === "") continue;
    if (!READONLY_COMMANDS.has(words[0])) return false;
  }
  return true;
}

const ALLOWED = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "find",
  "list",
  "web_search",
  "navigate_tree",
]);

export default function (pi: ExtensionAPI) {
  // PI_REPRO_CUSTOM_PROMPT=1 (run_e2e.sh --request custom): deliver the rewind
  // request as a custom message, not a user message, so no user entry is added
  // to the collapsed segment — as when the model rewinds on the hint.
  pi.on("input", async (event: any) => {
    if (process.env.PI_REPRO_CUSTOM_PROMPT !== "1")
      return { action: "continue" };
    if (event.source === "extension") return { action: "continue" };
    pi.sendMessage(
      {
        customType: "repro-rewind-request",
        content: event.text,
        display: true,
      },
      { triggerTurn: true },
    );
    // Print mode exits when the prompt returns: hold it until the run settles.
    await new Promise<void>((resolve) => {
      pi.on("agent_settled", () => resolve());
    });
    return { action: "handled" };
  });
  pi.on("tool_call", (event: any) => {
    const parent =
      typeof event.parentToolCallId === "string" &&
      event.parentToolCallId.length > 0
        ? event.parentToolCallId
        : undefined;
    const log = process.env.PI_REPRO_LOG;
    if (log) {
      const line = JSON.stringify({
        tool: event.toolName,
        id: event.toolCallId,
        ...(parent ? { parent } : {}),
        input: event.input,
      });
      appendFileSync(log, `${line}\n`);
    }
    if (ALLOWED.has(event.toolName)) return;
    if (
      process.env.PI_REPRO_READONLY_BASH === "1" &&
      event.toolName === "bash" &&
      typeof event.input?.command === "string" &&
      readonlyBash(event.input.command)
    ) {
      return;
    }
    if (
      process.env.PI_REPRO_CODEMODE === "1" &&
      event.toolName === "codemode" &&
      parent === undefined
    ) {
      return;
    }
    return {
      block: true,
      reason:
        "repro mode: this run records tool calls instead of executing them. Nothing was run. Continue.",
    };
  });
}
