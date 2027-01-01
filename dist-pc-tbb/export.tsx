/** /export of the pi CLI: its own page of the whole chat, as a download. */

import { type SessionId, str } from "@earendil-works/pi-roam/v1";
import type {
  ConversationKey,
  InputAuthor,
} from "@earendil-works/pi-roam/v1/harness";
import {
  type Command,
  DownloadIcon,
  useAction,
  useCommand,
  useHeld,
  usePeople,
} from "@earendil-works/pi-roam/v1/web";
import { usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import type { ExportPiece, ExportPlace } from "./durable/chat.ts";
import type { Note } from "./durable/export-clean.ts";
import type { More } from "./export-more.ts";
import { messages } from "./messages.ts";
import { navigateTreePlugin } from "./plugin.ts";
import { type PageAnswer, TreeRemote } from "./remote.ts";

export const ExportChat: Command = {
  id: navigateTreePlugin.id("export"),
  title: messages.message("exportChat"),
  icon: DownloadIcon,
};

/** The same with the words typed after it, the file's name: as in the CLI, one that ends in .jsonl gives the session file. */
export const ExportChatAs: Command<string> = {
  id: navigateTreePlugin.id("export-as"),
  title: messages.message("exportChat"),
  args: str(),
};

const NOTHING = [] as const;

/** Part of the message box, so it exports the chat the box is for, a subagent's too. Draws nothing. */
export function ExportPart({
  where: { session, conversation },
}: ComposerButtonProps) {
  // A phone keeps the main chat's box mounted, hidden, behind a subagent's tab.
  const shown = usePaneShown();
  return !shown ||
    session === undefined ||
    conversation === undefined ? null : (
    <ExportCommand conversation={conversation} session={session} />
  );
}

function ExportCommand({
  session,
  conversation,
}: {
  readonly session: SessionId;
  readonly conversation: ConversationKey;
}) {
  const hold = useHeld(TreeRemote, { session }, NOTHING);
  const reader = hold.kind === "ready" ? hold.held.can.read : undefined;
  const { run } = useAction(reader);
  const people = usePeople(session);
  const save =
    reader &&
    ((words: string) => {
      const typed = fileNameOf(words);
      const jsonl = typed.endsWith(".jsonl");
      return run(async (ctx) => {
        const texts: string[] = [];
        const tools: string[] = [];
        const notes: string[] = [];
        let from: ExportPlace | undefined;
        let own = "";
        do {
          const ask = { conversation, jsonl };
          // Casts: both answers are `unknown` on the wire.
          const piece = (await reader.exported(
            from ? { ...ask, from } : ask,
            ctx,
          )) as ExportPiece;
          texts.push(piece.text);
          if (piece.tools) tools.push(piece.tools);
          if (piece.notes) notes.push(piece.notes);
          own = piece.name;
          from = piece.next;
        } while (from);
        if (jsonl) {
          download(new Blob(texts, { type: "application/x-ndjson" }), typed);
          return;
        }
        const { html, hole, moreHole } = (await reader.exportPage(
          {},
          ctx,
        )) as PageAnswer;
        const [before = "", rest = ""] = html.split(hole);
        const [between = "", after = ""] = rest.split(moreHole);
        const chat = [...texts, ',"renderedTools":{', tools.join(","), "}}"];
        const names = new Map<string, string>();
        for (const { party, name } of people.kind === "ready"
          ? people.rows
          : [])
          if (party.kind === "person" && name) names.set(party.person, name);
        const more = moreOf(
          // Each has a comma after it.
          Object.entries(JSON.parse(`{${notes.join("").slice(0, -1)}}`)),
          names,
        );
        const page = [
          before,
          await base64(new Blob(chat)),
          between,
          await base64(new Blob([JSON.stringify(more)])),
          after,
        ];
        const name = typed || own;
        download(
          new Blob(page, { type: "text/html" }),
          /\.html?$/i.test(name) ? name : `${name}.html`,
        );
      });
    });
  useCommand(ExportChat, save && (() => save("")));
  useCommand(ExportChatAs, save);
  return null;
}

/** The file's name in the words typed: the path as the CLI reads it, a quoted one or up to the first space, and of that the last part. */
function fileNameOf(words: string): string {
  const typed = words.trimStart();
  const [, , quoted] = /^(["'])(.*?)\1/s.exec(typed) ?? [];
  const path = quoted ?? (/^["']/.test(typed) ? "" : typed.split(/\s/)[0]);
  return path?.split(/[\\/]/).pop() ?? "";
}

/** Who sent a message, as the chat in Pi Roam says it: a person's name is the one they have now. */
function nameOf(
  author: InputAuthor | null,
  names: ReadonlyMap<string, string>,
): string {
  switch (author?.kind) {
    case undefined:
      return "Agent";
    case "person":
      return names.get(author.person) ?? (author.name || "Someone");
    case "agent":
      return `Agent of ${author.name}`;
    case "subagent":
    case "conversation":
      return `Agent ${author.name}`;
    case "plugin":
      return author.name;
  }
}

/** The notes as the page takes them: names, and no ids of people. */
function moreOf(
  notes: readonly (readonly [string, unknown])[],
  names: ReadonlyMap<string, string>,
): More {
  const from = (author: unknown) => nameOf(author as InputAuthor | null, names);
  return Object.fromEntries(
    notes.map(([id, value]) => {
      const { author, mentions, after } = value as Note;
      return [
        id,
        {
          from: author === undefined ? undefined : from(author),
          mentions,
          after: after?.map(({ author, said, sentAt }) => ({
            from: from(author),
            said,
            sentAt,
          })),
        },
      ];
    }),
  );
}

async function base64(blob: Blob): Promise<string> {
  const reader = new FileReader();
  await new Promise((resolve, reject) => {
    reader.onload = resolve;
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  const url = String(reader.result);
  return url.slice(url.indexOf(",") + 1);
}

/** How long the browser gets to read the file. */
const READ_MS = 60_000;

function download(file: Blob, name: string): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), READ_MS);
}
