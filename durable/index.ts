/**
 * bb's half: pc-agentd loads this file and calls it with its host object
 * (exthost.ts in cad0p/pc-tenant).
 */
import type { Context } from "@earendil-works/chord/context";
import type { Extension, Harness } from "@earendil-works/pi-durable";
import { createTreeExtension } from "./extension.ts";
import { readSettings } from "./harness.ts";
import type { LineLevel } from "./lines.ts";
import { bindCore } from "./pi.ts";

/** The part of pc-agentd's host this extension uses. */
export interface AgentdHost {
  /** The person's pi folder on this machine: settings.json and the extension's own files. */
  readonly piDir: string;
  readonly harness: {
    /** The open Harness; undefined before it opens and after it closes. */
    open(): Harness | undefined;
    /** For work outside a task: chord's BACKGROUND_CONTEXT. */
    readonly context: Context;
  };
  readonly accounts: { groups(): readonly AccountGroup[] };
  notice(message: string, level?: LineLevel): void;
  log(message: string): void;
}

/** One provider's accounts, by their provider names. */
export interface AccountGroup {
  readonly base: string;
  readonly order: readonly string[];
}

/** Provider account -> the provider it is an account of. */
export function aliasesOf(
  groups: readonly AccountGroup[],
): Record<string, string> {
  return Object.fromEntries(
    groups.flatMap(({ base, order }) =>
      order.filter((id) => id !== base).map((id) => [id, base]),
    ),
  );
}

export default function navigateTree(host: AgentdHost): Extension {
  const agentDir = host.piDir;
  const settings = () => readSettings(agentDir);
  return createTreeExtension(
    {
      agentDir,
      settings,
      context: host.harness.context,
      harness: () => host.harness.open(),
      readEnv: (name) => process.env[name],
      aliases: () => aliasesOf(host.accounts.groups()),
      notify: (_id, text, level) => host.notice(text, level),
      log: (message) => host.log(message),
    },
    bindCore({ agentDir, settings }),
  );
}
