import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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
 *   sandbox's own and writable, and so are a few /proc/self files of the
 *   sandbox's own processes (comm, oom_score_adj); a write anywhere else fails
 *   with "Read-only file system".
 * - When the run's session file is under /tmp or /run (as named, or with
 *   symlinks resolved), that file alone is mounted back, read-only, so the
 *   file the done message names stays readable. Only the file: its directory
 *   may be /tmp itself.
 * - Every namespace is unshared: no network, abstract sockets included, and no
 *   view of the host's processes.
 * - A read-only mount still lets a client connect to a unix socket file. The
 *   private /tmp and /run hide most of them (systemd, D-Bus, docker, X11).
 *   Every other socket file bound on the host when the call starts (read from
 *   /proc/net/unix: a browser's SingletonSocket, a password manager's, a
 *   gpg-agent's) has /dev/null mounted over it. When /proc/net/unix cannot be
 *   read or has an unexpected header, the call is blocked. Not covered: a
 *   socket created after the scan, a hard link to a socket made on the host
 *   beforehand, a path with a newline. A socket or its directory that
 *   disappears between the scan and the mount makes bwrap refuse the call
 *   ("Can't mkdir parents", "Can't create file"): it fails closed.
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

const UNIX_TABLE_HEADER =
  /^Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path\s*$/;

/**
 * Socket files bound on the host outside the private /tmp and /run, from
 * /proc/net/unix (the path is everything after the seventh column, spaces
 * included). `undefined` when the table cannot be read or its header is not
 * the expected one.
 */
export function hostSocketPaths(
  table: string | undefined = readProcNetUnix(),
): string[] | undefined {
  if (table === undefined) return undefined;
  const lines = table.split("\n");
  // Another column layout would mask nothing: treat it as unreadable.
  if (!UNIX_TABLE_HEADER.test(lines[0] ?? "")) return undefined;
  const paths = new Set<string>();
  for (const line of lines.slice(1)) {
    const path = line.match(/^(?:\S+\s+){7}(\/.*)$/)?.[1];
    if (path && !/^\/(?:tmp|run)(?:\/|$)/.test(path) && isSocketFile(path)) {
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
 * The session file mounts: `[source, destination]` pairs. The private /tmp
 * and /run hide a session file there, so its real path (symlinks resolved) is
 * mounted back when that is under them, and so is the path pi gave, when that
 * is under them and differs (a symlink in /tmp). Anywhere else the read-only
 * root already shows it, and mounting onto a symlink there would make bwrap
 * refuse every call.
 */
export function hiddenSessionFile(sessionFile: unknown): [string, string][] {
  if (typeof sessionFile !== "string") return [];
  let real: string;
  try {
    real = realpathSync(sessionFile);
  } catch {
    return [];
  }
  const hidden = (path: string) => /^\/(?:tmp|run)\//.test(path);
  const mounts: [string, string][] = [];
  if (hidden(real)) mounts.push([real, real]);
  if (sessionFile !== real && hidden(sessionFile)) {
    mounts.push([real, sessionFile]);
  }
  return mounts;
}

/**
 * The command run by `bash -c` inside the sandbox, single-quoted.
 * `keep`: `[source, destination]` files mounted read-only over the private
 * /tmp and /run.
 * `mask`: socket paths that get /dev/null mounted over them.
 */
export function sandboxedBash(
  command: string,
  opts: {
    keep?: readonly (readonly [string, string])[];
    mask?: readonly string[];
    /** Extra bwrap mount arguments, already quoted (PI_REPRO_SINK). */
    mounts?: readonly string[];
  } = {},
): string {
  return [
    ...SANDBOX_HEAD,
    ...(opts.mounts ?? []),
    ...(opts.keep ?? []).map(
      ([source, destination]) =>
        `--ro-bind-try ${shellQuote(source)} ${shellQuote(destination)}`,
    ),
    ...(opts.mask ?? []).map(
      (socket) => `--ro-bind-try /dev/null ${shellQuote(socket)}`,
    ),
    ...SANDBOX_TAIL,
    shellQuote(command),
  ].join(" ");
}

/**
 * PI_REPRO_SINK=<dir> (run_idle.sh, #153): one writable scratch view of the
 * machine for the whole run, so a persist step behaves as on a real machine
 * and nothing real changes. The idle message asks the model to persist before
 * it rewinds: a blocked or vanishing write sends it debugging the environment
 * instead (seen with per-call throwaway overlays).
 *
 * - bash (in the bwrap sandbox) sees /home through an overlay whose upper
 *   layer is <dir>/upper/home, and /data/tmp bound to <dir>/datatmp. Writes
 *   persist across calls for the run.
 * - write, edit and read on those paths go to the same files: write and edit
 *   always (an edit copies the original up first), read when a copy exists.
 *   The result text names the original path.
 * - Any other path goes to <dir>/other/<path>, which bash does not see.
 */
const sinkPaths = new Map<string, { sink: string; original: string }>();

function sinkTarget(sink: string, original: string): string {
  if (original === "/home" || original.startsWith("/home/")) {
    return join(sink, "upper", original);
  }
  if (original === "/data/tmp" || original.startsWith("/data/tmp/")) {
    return join(sink, "datatmp", original.slice("/data/tmp".length));
  }
  return join(sink, "other", original);
}

function sinkMounts(sink: string): string[] {
  for (const dir of ["upper/home", "work/home", "datatmp"]) {
    mkdirSync(join(sink, dir), { recursive: true });
  }
  return [
    "--overlay-src /home",
    "--overlay " +
      shellQuote(join(sink, "upper/home")) +
      " " +
      shellQuote(join(sink, "work/home")) +
      " /home",
    "--bind " + shellQuote(join(sink, "datatmp")) + " /data/tmp",
  ];
}

function redirectToSink(event: any, cwd: string, sink: string): void {
  const path = event.input?.path;
  if (typeof path !== "string" || path.length === 0) return;
  const original = isAbsolute(path) ? path : resolve(cwd, path);
  const target = sinkTarget(sink, original);
  if (event.toolName === "read") {
    if (!existsSync(target)) return;
  } else {
    mkdirSync(dirname(target), { recursive: true });
    if (
      event.toolName === "edit" &&
      !existsSync(target) &&
      existsSync(original)
    ) {
      copyFileSync(original, target);
    }
  }
  event.input.path = target;
  sinkPaths.set(event.toolCallId, { sink: target, original });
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
    // PI_REPRO_PROMPT_AS=user (run_idle.sh --prompt-as user, #153): send the
    // prompt as a user message, as the user typed it, but still hold print
    // mode open below.
    if (process.env.PI_REPRO_PROMPT_AS === "user") {
      pi.sendUserMessage(event.text);
    } else {
      pi.sendMessage(
        {
          customType: "repro-rewind-request",
          content: event.text,
          display: true,
        },
        { triggerTurn: true },
      );
    }
    // Print mode exits when the prompt returns: hold it until the run settles.
    // PI_REPRO_HOLD_IDLE_MS (run_idle.sh, #153): hold until no run has started
    // for that long after a settle, so a turn an extension starts on its own
    // later (the idle rewind) runs too.
    const holdMs = Number(process.env.PI_REPRO_HOLD_IDLE_MS ?? 0);
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      pi.on("agent_start", () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
      });
      pi.on("agent_settled", () => {
        if (!(holdMs > 0)) return resolve();
        if (timer) clearTimeout(timer);
        timer = setTimeout(resolve, holdMs);
      });
    });
    return { action: "handled" };
  });
  // PI_REPRO_IDLE_AS (run_idle.sh, #153): the idle message prints the run's
  // short maxBackgroundWait ("6s"), which gives the replay away. Show the
  // model the real value instead. Load this extension after the extension
  // under test: its own context handler rebuilds the messages.
  const idleAs = process.env.PI_REPRO_IDLE_AS;
  if (idleAs) {
    const fix = (text: string) =>
      text.replace(
        /^\[navigate_tree idle\] No activity for \S+ /,
        `[navigate_tree idle] No activity for ${idleAs} `,
      );
    pi.on("context", (event: any) => {
      const messages = event.messages.map((message: any) => {
        if (message?.customType !== "navigate-tree-idle-rewind") return message;
        const content =
          typeof message.content === "string"
            ? fix(message.content)
            : message.content.map((part: any) =>
                part?.type === "text"
                  ? { ...part, text: fix(part.text) }
                  : part,
              );
        return { ...message, content };
      });
      return { messages };
    });
  }
  pi.on("tool_result", (event: any) => {
    const redirected = sinkPaths.get(event.toolCallId);
    if (!redirected) return;
    sinkPaths.delete(event.toolCallId);
    const content = (event.content ?? []).map((part: any) =>
      part?.type === "text"
        ? {
            ...part,
            text: part.text.split(redirected.sink).join(redirected.original),
          }
        : part,
    );
    return { content };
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
    const sink = process.env.PI_REPRO_SINK;
    if (sink && ["read", "write", "edit"].includes(event.toolName)) {
      redirectToSink(event, ctx?.cwd ?? process.cwd(), sink);
      return;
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
      event.input.command = sandboxedBash(event.input.command, {
        keep: hiddenSessionFile(ctx?.sessionManager?.getSessionFile?.()),
        mask,
        ...(process.env.PI_REPRO_SINK
          ? { mounts: sinkMounts(process.env.PI_REPRO_SINK) }
          : {}),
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
