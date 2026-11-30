import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, lstatSync, readFileSync } from "node:fs";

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
 * PI_REPRO_READONLY_BASH=1 (run_e2e.sh --readonly-bash, #147): let every bash
 * call run, inside a bubblewrap sandbox, so a run can measure how the model
 * searches its session file. No allowlist decides which commands may run: an
 * allowlist of "read-only" commands both let writes through (`sed w`,
 * `sort -o`, a heredoc piped to `sh`) and refused plain reads (a `jq` filter
 * with `|`).
 *
 * - The whole filesystem is mounted read-only. /tmp, /run and /dev are the
 *   sandbox's own and writable; a write anywhere else fails with "Read-only
 *   file system".
 * - The run's session file alone is mounted back, read-only, so the file the
 *   done message names stays readable when it lives under /tmp. Only the file:
 *   its directory may be /tmp itself.
 * - Every namespace is unshared: no network, abstract sockets included, and no
 *   view of the host's processes.
 * - A read-only mount still lets a client connect to a unix socket file. The
 *   private /tmp and /run hide most of them (systemd, D-Bus, docker, X11).
 *   Every other socket file bound on the host when the call starts (read from
 *   /proc/net/unix: a browser's SingletonSocket, a password manager's, a
 *   gpg-agent's) has /dev/null mounted over it. When /proc/net/unix cannot be
 *   read, the call is blocked. Not covered: a socket created after the scan, a
 *   hard link to a socket made on the host beforehand, a path with a newline.
 *   A socket whose directory disappears between the scan and the mount makes
 *   bwrap refuse the call ("Can't mkdir parents"): it fails closed.
 * - Reads are not restricted: the model can read any file the user can,
 *   secrets included, and the environment is inherited. That is what the
 *   `read` tool already allows; with no network, the transcript is the only
 *   way out.
 */
const SANDBOX_HEAD = [
  "bwrap",
  "--ro-bind / /",
  "--dev /dev",
  "--proc /proc",
  "--tmpfs /tmp",
  "--tmpfs /run",
];
const SANDBOX_TAIL = [
  "--unshare-all",
  "--die-with-parent",
  "--new-session",
  "-- bash -c",
];

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * /proc/net/unix also lists sockets whose path does not exist here (bound in
 * another mount namespace, or already removed): bwrap cannot mount over those.
 */
function isSocketFile(path: string): boolean {
  try {
    return lstatSync(path).isSocket();
  } catch {
    return false;
  }
}

/**
 * Socket files bound on the host outside the private /tmp and /run, from
 * /proc/net/unix (the path is everything after the seventh column, spaces
 * included). `undefined` when the table cannot be read.
 */
export function hostSocketPaths(
  table: string | undefined = readProcNetUnix(),
): string[] | undefined {
  if (table === undefined) return undefined;
  const paths = new Set<string>();
  for (const line of table.split("\n").slice(1)) {
    const path = line.match(/^(?:\S+\s+){7}(\/.*)$/)?.[1];
    if (
      path &&
      !/^\/(?:tmp|run)(?:\/|$)/.test(path) &&
      isSocketFile(path)
    ) {
      paths.add(path);
    }
  }
  return [...paths];
}

function readProcNetUnix(): string | undefined {
  try {
    return readFileSync("/proc/net/unix", "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The command run by `bash -c` inside the sandbox, single-quoted.
 * `keep`: files mounted back read-only over the private /tmp and /run.
 * `mask`: socket paths that get /dev/null mounted over them.
 */
export function sandboxedBash(
  command: string,
  opts: { keep?: readonly string[]; mask?: readonly string[] } = {},
): string {
  return [
    ...SANDBOX_HEAD,
    ...(opts.keep ?? []).map(
      (path) => `--ro-bind-try ${shellQuote(path)} ${shellQuote(path)}`,
    ),
    ...(opts.mask ?? []).map(
      (socket) => `--ro-bind-try /dev/null ${shellQuote(socket)}`,
    ),
    ...SANDBOX_TAIL,
    shellQuote(command),
  ].join(" ");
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
  pi.on("tool_call", (event: any, ctx: any) => {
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
      typeof event.input?.command === "string"
    ) {
      // The log above has the model's own command; this is what runs.
      const mask = hostSocketPaths();
      if (mask === undefined) {
        return {
          block: true,
          reason:
            "repro mode: /proc/net/unix could not be read, so the sandbox cannot hide the host's sockets. Nothing was run. Continue.",
        };
      }
      const sessionFile = ctx?.sessionManager?.getSessionFile?.();
      event.input.command = sandboxedBash(event.input.command, {
        keep: typeof sessionFile === "string" ? [sessionFile] : [],
        mask,
      });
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
