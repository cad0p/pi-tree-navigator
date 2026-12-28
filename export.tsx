/** /export of the pi CLI: its own page of the whole chat, as a download. */

import { type SessionId, str } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
  type Command,
  DownloadIcon,
  useAction,
  useCommand,
  useHeld,
} from "@earendil-works/pi-roam/v1/web";
import { usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import type { ExportPiece } from "./durable/chat.ts";
import { messages } from "./messages.ts";
import { navigateTreePlugin } from "./plugin.ts";
import { TreeRemote } from "./remote.ts";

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
  const save =
    reader &&
    ((words: string) => {
      const typed = fileNameOf(words);
      const jsonl = typed.endsWith(".jsonl");
      return run(async (ctx) => {
        const texts: string[] = [];
        let next: number | undefined = 0;
        let leaf: string | null | undefined;
        let own = "";
        while (next !== undefined) {
          const ask = { conversation, jsonl, from: next };
          // Casts: both answers are `unknown` on the wire.
          const piece = (await reader.exported(
            leaf === undefined ? ask : { ...ask, leaf },
            ctx,
          )) as ExportPiece;
          texts.push(piece.text);
          own = piece.name;
          leaf = piece.leaf;
          next = piece.next;
        }
        if (jsonl) {
          download(new Blob(texts, { type: "application/x-ndjson" }), typed);
          return;
        }
        const { html, hole } = (await reader.exportPage(
          { theme: themeNow() },
          ctx,
        )) as { html: string; hole: string };
        const [before = "", after = ""] = html.split(hole);
        const page = [before, await base64(new Blob(texts)), after];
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

/** The last part of a typed path, without the quotes the CLI takes around one. */
function fileNameOf(words: string): string {
  const path = words.trim().replace(/^(["'])(.*)\1$/, "$2");
  return path.split(/[\\/]/).pop()?.trim() ?? "";
}

/** The look the person has on in Pi Roam: chosen there, else the system's. */
function themeNow(): "dark" | "light" {
  const chosen = document.documentElement.dataset.colorScheme;
  if (chosen === "dark" || chosen === "light") return chosen;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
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
