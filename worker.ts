/** Pi Roam's half: the extension in every conversation of a session. */
import { homedir } from "node:os";
import { join } from "node:path";
import type { Extension, Harness } from "@earendil-works/pi-durable";
import {
  BACKGROUND_CONTEXT,
  type Context,
  contribute,
  defineFacet,
  type EpochMs,
  invalid,
  type PersonId,
  type Reference,
  reportError,
  until,
} from "@earendil-works/pi-roam/v1";
import {
  type ConversationKey,
  conversationId,
  conversationKey,
  inputAuthor,
  inputMentions,
  saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import {
  PartyMention,
  WorkspaceMention,
} from "@earendil-works/pi-roam/v1/mentions";
import { SessionMention } from "@earendil-works/pi-roam/v1/sessions";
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
import { Expansion } from "@earendil-works/pi-roam/v1/worker/mentions";
import { stopConversation } from "@earendil-works/pi-roam/v1/worker/sessions";
import type { Chat } from "./durable/chat.ts";
import type { ExportReader, Mention, Part } from "./durable/export-clean.ts";
import {
  EXPORT_COLORS,
  EXPORT_HOLE,
  EXPORT_MORE_HOLE,
  EXPORT_PAGE,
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
import { cacheTouch } from "./durable/warming.ts";
import { navigateTreePlugin } from "./plugin.ts";
import { type PageAnswer, TreeRemote } from "./remote.ts";
import { MENTIONS_MAX, ReadersRights } from "./rights.ts";

const context = BACKGROUND_CONTEXT;

function log(message: string): void {
  reportError(message, new Error(message), context);
}

const FOLDER_FILE = Symbol.for("pc.subagents.project-file");
type FolderFile = (
  conversation: ConversationKey,
  name: string,
  context: Context,
) => Promise<string | undefined>;

/**
 * Plugins that have something to tell the model after a rewind, by name. Each
 * gets the texts the chat still shows, and answers what comes behind the
 * summary; undefined when there is nothing new.
 */
const REWOUND = Symbol.for("pi-tree-navigator.rewound");
type Rewound = (
  conversation: ConversationKey,
  shown: readonly string[],
  context: Context,
) => Promise<string | undefined>;
/** A rewind waits no longer than this for them. */
const REWOUND_MS = 15_000;

/** Asks them all at once; one that fails or takes too long says nothing. */
async function rewound(id: number, shown: readonly string[]) {
  const plugins = (globalThis as { [REWOUND]?: Map<string, Rewound> })[REWOUND];
  const answers = [...(plugins ?? [])].map(async ([from, ask]) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("it took too long")),
        REWOUND_MS,
      );
    });
    try {
      const text = await Promise.race([
        ask(conversationKey(id as never), shown, context),
        late,
      ]);
      return text ? [{ from, text }] : [];
    } catch (error) {
      log(
        `navigate_tree: ${from} said nothing after a rewind: ${String(error)}`,
      );
      return [];
    } finally {
      clearTimeout(timer);
    }
  });
  return (await Promise.all(answers)).flat();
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

/** Mentions that add a name and an id, of whoever the chat's readers see anyway. */
const NAMES = new Set<string>([
  PartyMention.name,
  // pi.providers exports no names of its mention types.
  "pi.providers.model",
  "pi.providers.thinking",
]);
/** Mentions that add where a place is and what new sessions get there: nothing to read, and not everyone may know it. */
const PLACES = new Set<string>([SessionMention.name, WorkspaceMention.name]);

/** How long one piece of a download may read again what was mentioned. */
const AGAIN_MS = 10_000;

/** What a mention added, without its number and the hint that it is on another machine than the tools: they may have moved. */
const added = (parts: readonly Part[]) =>
  JSON.stringify(
    parts.map((part, i) =>
      i === 0
        ? { ...part, text: part.text?.replace(/ (?:n|note)="[^"]*"/g, "") }
        : part,
    ),
  );

/** Takes a chat apart for a download by `person`. */
function exportReader(
  person: PersonId | undefined,
  conversation: ConversationKey,
  rights: Reference<typeof ReadersRights>,
  expansion: Reference<typeof Expansion>,
  ctx: Context,
): ExportReader {
  const deadline = (Date.now() + AGAIN_MS) as EpochMs;
  const other = (author: unknown) =>
    (author as { person?: unknown } | undefined)?.person !== person;
  return {
    other,
    sent: (input, content) => {
      const author = inputAuthor(input);
      if (!author) return;
      const stored = inputMentions(input);
      const said = saidParts(content, input);
      let at = content.length;
      for (const { blocks } of stored) at -= blocks;
      const head = content.slice(0, at - said.length);
      const mentions = stored.map(({ type, subject, label, blocks }) => {
        const parts: readonly Part[] = content.slice(at, at + blocks);
        at += blocks;
        return { type, subject, label, parts };
      });
      const byPerson = author.kind === "person";
      return { author, other: other(author), byPerson, head, said, mentions };
    },
    mayRead: async (mentions) => {
      const asked = mentions.filter(
        ({ type }) => !NAMES.has(type) && !PLACES.has(type),
      );
      const may = new Set<Mention>(
        mentions.filter(({ type }) => NAMES.has(type)),
      );
      for (let i = 0; person && i < asked.length; i += MENTIONS_MAX) {
        const some = asked.slice(i, i + MENTIONS_MAX);
        const answers = await rights.mayRead(
          {
            person,
            mentions: some.map(({ type, subject }) => ({ type, subject })),
          },
          ctx,
        );
        some.forEach((mention, n) => {
          if (answers[n] === true) may.add(mention);
        });
      }
      return mentions.map((mention) => may.has(mention));
    },
    // Pi Roam reads them again as it did when the message was sent.
    unchanged: async (input, { mentions }) => {
      const stored = inputMentions(input);
      // Without a subject it was of a type Pi Roam didn't have, and one that it has now would refuse them all.
      const asked = stored.filter(({ subject }) => subject !== null);
      const again = await expansion
        .expand(
          {
            conversation,
            // Without the words: a command in them would run.
            text: "",
            mentions: asked.map(({ type, subject, label, at, end }) => ({
              type,
              subject,
              label,
              at,
              end,
            })),
            deadline,
          },
          ctx,
        )
        .catch((error: unknown) => {
          log(`navigate_tree: mentions were not read again: ${String(error)}`);
        });
      return mentions.map(({ type, parts }, i) => {
        if (NAMES.has(type)) return true;
        const then = stored[i];
        const now = then && again?.mentions[asked.indexOf(then)];
        if (!now) return undefined;
        if (added(now.content) === added(parts)) return true;
        // What didn't fit was cut by what else was mentioned, and a picture is stored as the model of that time takes it.
        const whole = [then, now.mention].every(
          ({ outcome }) => outcome === "expanded",
        );
        return whole && !parts.some(({ type }) => type === "image")
          ? false
          : undefined;
      });
    },
    shows: ({ type, parts }) =>
      parts.length > 0 && !NAMES.has(type) && !PLACES.has(type),
  };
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
        processStartedAt: performance.timeOrigin,
        // pc-cache-warming keeps the chat's prompt cache warm over a restart and
        // records when it was last answered from it (warming.ts).
        cacheTouchedAt: async (id) => cacheTouch(runtime.value.dir, id),
        accountOf: (provider) => accounts.accountOf(provider),
        aliases: () => aliasesOf(accounts.groups()),
        notify: (id, text, level) => {
          notify(id, { text, level }).catch((error: unknown) =>
            log(`navigate_tree: a notice was not written: ${String(error)}`),
          );
        },
        log,
        said,
        // pc-subagents reads it on the chat's machine, after the person's yes to the folder.
        folderFile: async (id, name) =>
          (globalThis as { [FOLDER_FILE]?: FolderFile })[FOLDER_FILE]?.(
            conversationKey(id as never),
            name,
            context,
          ),
        rewound,
        docs: { live: LiveDoc, inbox: InboxDoc },
        recordUsage: (tx, id, model, usage) =>
          recordUsage(tx, id, "models", `${model.provider}/${model.id}`, usage),
        changed: () => {
          for (const tell of watchers) tell();
        },
      },
      bindCore({ agentDir, settings }),
    );
    const { extension, heal, close } = tree;
    // Without this an idle timer of the old code still fires after an update.
    self.open(async () => undefined, close);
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
    (_params, principal, _admitted, self) => {
      const session = self.registry(SessionHarness);
      const rights = self.get(ReadersRights, {});
      const expansion = self.get(Expansion, {});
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
        place: async ({ conversation }, ctx) => ({
          here: await (await chatOf(conversation, ctx)).place(),
        }),
        text: async ({ conversation, id }, ctx) =>
          (await (await chatOf(conversation, ctx)).textOf(id)) ?? null,
        exportPage: async (): Promise<PageAnswer> => ({
          html: EXPORT_PAGE,
          hole: EXPORT_HOLE,
          moreHole: EXPORT_MORE_HOLE,
        }),
        exported: async ({ conversation, ...ask }, ctx) =>
          (await chatOf(conversation, ctx)).exported(
            ask,
            toolDrawer(EXPORT_COLORS),
            exportReader(
              principal.kind === "person" ? principal.person : undefined,
              conversation,
              rights,
              expansion,
              ctx,
            ),
          ),
        goTo: async ({ conversation, id, summarize, instructions }, ctx) => {
          const chat = await chatOf(conversation, ctx);
          // A move that is under way is no answer to stop.
          if (!(await chat.moving()) && (await chat.working())) {
            await stopConversation(await opened(ctx), conversation, ctx);
          }
          const answer = await chat.goTo(chat.piId(id), {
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
