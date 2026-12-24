/** Pi Roam's half: the extension in every conversation of a session. */
import { homedir } from "node:os";
import { join } from "node:path";
import type { Extension, Harness } from "@earendil-works/pi-durable";
import {
  BACKGROUND_CONTEXT,
  contribute,
  defineFacet,
  reportError,
} from "@earendil-works/pi-roam/v1";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
  HarnessPlugins,
  SessionHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { createTreeExtension } from "./durable/extension.ts";
import { readSettings } from "./durable/harness.ts";
import { aliasesOf } from "./durable/index.ts";
import type { Line } from "./durable/lines.ts";
import { KINDS } from "./durable/mirror.ts";
import { bindCore } from "./durable/pi.ts";
import { roamAccounts } from "./durable/roam-accounts.ts";
import { navigateTreePlugin } from "./plugin.ts";

const context = BACKGROUND_CONTEXT;

function log(message: string): void {
  reportError(message, new Error(message), context);
}

export default defineFacet((host) => {
  contribute(host, navigateTreePlugin.id("anchors"), (self) => {
    const session = self.registry(SessionHarness);
    const runtime = self.registry(WorkerRuntime);
    // Where Pi Roam's own unit binds the person's pi files.
    const agentDir = join(homedir(), ".config", "pi");
    const settings = () => readSettings(agentDir);
    const accounts = roamAccounts(() => runtime.value.dir, log);
    const open = (): Harness | undefined => {
      const now = session.value;
      return now && !now.closing ? now.durable : undefined;
    };
    /** pi's notice: a line in the chat that the model never reads. */
    const notify = async (id: number, line: Line): Promise<void> => {
      const chat = await open()?.conversation(id as never, context);
      await chat?.submit(
        {
          type: "write",
          entry: { kind: KINDS.notice, data: { line } },
        } as never,
        context,
      );
    };
    const extension = createTreeExtension(
      {
        agentDir,
        settings,
        context,
        harness: open,
        readEnv: (name) => process.env[name],
        accountOf: (provider) => accounts.accountOf(provider),
        aliases: () => aliasesOf(accounts.groups()),
        notify: (id, text, level) => {
          notify(id, { text, level }).catch((error: unknown) =>
            log(`navigate_tree: a notice was not written: ${String(error)}`),
          );
        },
        log,
      },
      bindCore({ agentDir, settings }),
    );
    self.contribute(HarnessPlugins, [
      {
        ...extension,
        // Offered to the model under its own name, as in the CLI.
        tools: extension.tools?.map((tool) => ({ ...tool, direct: true })),
      } as Extension,
    ]);
  });
});
