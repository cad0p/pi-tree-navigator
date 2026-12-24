/**
 * Which provider a Pi Roam conversation is on, by the person's own name for it.
 * The rules are pi-fallback-provider's; scripts/pack-pc.sh bundles them.
 */
import { readFileSync } from "node:fs";
import {
  accountsFilePath,
  parseAccountsJson,
} from "../node_modules/@cad0p/pi-fallback-provider/shared/pi.ts";
import { readProviderNaming } from "../node_modules/@cad0p/pi-fallback-provider/shared/providers.ts";
import type { AccountGroup } from "./index.ts";

/** A model switch must be seen by the request after it; one read serves a turn's hooks. */
const MEMO_MS = 2_000;

export interface RoamAccounts {
  groups(): readonly AccountGroup[];
  /** The account of a conversation's model provider, which Roam names by a thing's id. */
  accountOf(provider: string): string | undefined;
}

export function roamAccounts(
  workerDir: () => string,
  log: (message: string) => void,
): RoamAccounts {
  let read = 0;
  let groups: readonly AccountGroup[] = [];
  let nameOf: (thing: string) => string | undefined = () => undefined;
  const refresh = () => {
    if (Date.now() - read < MEMO_MS) return;
    read = Date.now();
    try {
      groups = parseAccountsJson(readFileSync(accountsFilePath(), "utf8"));
    } catch {
      // No such file: the person has no second account.
      groups = [];
    }
    try {
      nameOf = readProviderNaming(
        workerDir(),
        groups.flatMap(({ order }) => [...order]),
      ).nameOf;
    } catch (error) {
      nameOf = () => undefined;
      log(
        `navigate_tree: the model providers are unreadable: ${String(error)}`,
      );
    }
  };
  return {
    groups() {
      refresh();
      return groups;
    },
    accountOf(provider) {
      refresh();
      return nameOf(provider);
    },
  };
}
