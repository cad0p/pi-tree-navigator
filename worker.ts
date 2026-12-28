/** Pi Roam's half: the extension in every conversation of a session. */
import { homedir } from "node:os";
import { join } from "node:path";
import type { Extension, Harness } from "@earendil-works/pi-durable";
import {
  BACKGROUND_CONTEXT,
  type Context,
  contribute,
  defineFacet,
  invalid,
  reportError,
  until,
} from "@earendil-works/pi-roam/v1";
import {
  type ConversationKey,
  conversationId,
  inputAuthor,
  saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import {
  admitBySessionAccess,
  InboxDoc,
  LiveDoc,
  recordUsage,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
  HarnessPlugins,
  type OpenHarness,
  SessionHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { stopConversation } from "@earendil-works/pi-roam/v1/worker/sessions";
import type { Chat } from "./durable/chat.ts";
import {
  EXPORT_COLORS,
  EXPORT_HOLE,
  EXPORT_PAGES,
} from "./durable/export-page.ts";
import { toolDrawer } from "./durable/export-tools.ts";
import { createTree, type Tree } from "./durable/extension.ts";
import { readSettings } from "./durable/harness.ts";
import { aliasesOf } from "./durable/index.ts";
import type { Line } from "./durable/lines.ts";
import { KINDS } from "./durable/mirror.ts";
import { bindCore } from "./durable/pi.ts";
import { roamAccounts } from "./durable/roam-accounts.ts";
import { plainText, TREE_FILTERS, type TreeFilter } from "./durable/tree.ts";
import { navigateTreePlugin } from "./plugin.ts";
import { TreeRemote } from "./remote.ts";

const context = BACKGROUND_CONTEXT;

function log(message: string): void {
  reportError(message, new Error(message), context);
}

// Where Pi Roam's own unit binds the person's pi files.
const agentDir = join(homedir(), ".config", "pi");
const settings = () => readSettings(agentDir);

/** pi's treeFilterMode setting, or its default. */
function filterOf(value: unknown): TreeFilter {
  return TREE_FILTERS.find((filter) => filter === value) ?? "default";
}

/** What a person typed: Pi Roam puts who sent it, and what it expands, around it. */
function said(input: { kind: string; data?: unknown }, content: unknown) {
  return Array.isArray(content) && inputAuthor(input)
    ? plainText(saidParts(content, input))
    : undefined;
}

export default defineFacet((host) => {
  /** Made with the extension below; the pane asks only a session with a harness. */
  let tree: Tree | undefined;
  /** The panes to tell that a chat has changed. */
  const watchers = new Set<() => void>();

  contribute(host, navigateTreePlugin.id("anchors"), (self) => {
    const session = self.registry(SessionHarness);
    const runtime = self.registry(WorkerRuntime);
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
    tree = createTree(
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
        said,
        docs: { live: LiveDoc, inbox: InboxDoc },
        recordUsage: (tx, id, model, usage) =>
          recordUsage(tx, id, "models", `${model.provider}/${model.id}`, usage),
        changed: () => {
          for (const tell of watchers) tell();
        },
      },
      bindCore({ agentDir, settings }),
    );
    const { extension, heal } = tree;
    until(session, (now) => now !== undefined, context)
      .then(heal)
      .catch((error: unknown) =>
        log(`navigate_tree: looking for a held chat failed: ${String(error)}`),
      );
    self.contribute(HarnessPlugins, [
      {
        ...extension,
        // Offered to the model under its own name, as in the CLI.
        tools: extension.tools?.map((tool) => ({ ...tool, direct: true })),
      } as Extension,
    ]);
  });

  host.serve(
    TreeRemote,
    (_params, _principal, _admitted, self) => {
      const session = self.registry(SessionHarness);
      const changes = self.writable(0);
      const tell = () => changes.set(changes.value + 1);
      self.open(
        async () => {
          watchers.add(tell);
        },
        () => {
          watchers.delete(tell);
        },
      );
      const { doubleEscapeAction: action } = settings();
      const doubleEscape = self.writable<"tree" | "fork" | "none">(
        // pi's default is "tree".
        action === "fork" || action === "none" ? action : "tree",
      );
      const opened = async (ctx: Context): Promise<OpenHarness> =>
        // Defined: `until` answers the first value its test passes.
        (await until(session, (now) => now !== undefined, ctx)) as OpenHarness;
      const chatOf = async (
        key: ConversationKey,
        ctx: Context,
      ): Promise<Chat> => {
        await opened(ctx);
        const chat = await tree?.open(conversationId(key) as unknown as number);
        if (!chat) throw invalid("args", `no conversation ${key} here`);
        return chat;
      };
      return {
        // A writable becomes state through a derive.
        changes: () => self.derive([changes], ([value]) => value),
        doubleEscape: () => self.derive([doubleEscape], ([value]) => value),
        tree: async ({ conversation, filter, search }, ctx) => {
          const now = settings();
          const used = filter ?? filterOf(now.treeFilterMode);
          const chat = await chatOf(conversation, ctx);
          const { skipPrompt } = (now.branchSummary ?? {}) as {
            skipPrompt?: unknown;
          };
          return {
            ...(await chat.tree(used, search)),
            filter: used,
            moving: (await chat.moving())?.id ?? null,
            skipPrompt: skipPrompt === true,
          };
        },
        text: async ({ conversation, id }, ctx) =>
          (await (await chatOf(conversation, ctx)).textOf(id)) ?? null,
        exportPage: async ({ theme }) => ({
          html: EXPORT_PAGES[theme],
          hole: EXPORT_HOLE,
        }),
        exported: async ({ conversation, theme, ...ask }, ctx) =>
          (await chatOf(conversation, ctx)).exported(
            ask,
            toolDrawer(EXPORT_COLORS[theme]),
          ),
        goTo: async ({ conversation, id, summarize, instructions }, ctx) => {
          const chat = await chatOf(conversation, ctx);
          // A move that is under way is no answer to stop.
          if (!(await chat.moving()) && (await chat.working())) {
            await stopConversation(await opened(ctx), conversation, ctx);
          }
          const answer = await chat.goTo(id, {
            summarize,
            instructions,
            signal: ctx.abortSignal ?? new AbortController().signal,
          });
          for (const each of watchers) each();
          return answer;
        },
        moveEnd: async ({ conversation }, ctx) =>
          (await (
            await chatOf(conversation, ctx)
          ).moveEnd(ctx.abortSignal ?? new AbortController().signal)) ?? null,
        cancelMove: async ({ conversation }, ctx) => {
          await (await chatOf(conversation, ctx)).cancelMove();
          return true;
        },
        setLabel: async ({ conversation, id, label }, ctx) => {
          const done = await (await chatOf(conversation, ctx)).setLabel(
            id,
            label.trim() || undefined,
          );
          for (const each of watchers) each();
          return done;
        },
      };
    },
    { admit: admitBySessionAccess(TreeRemote) },
  );
});
