/** /export of the pi CLI: its own page of the whole chat, as a download. */

import type { SessionId } from "@earendil-works/pi-roam/v1";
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
  useCommand(
    ExportChat,
    reader &&
      (() =>
        run(async (ctx) => {
          // Casts: both answers are `unknown` on the wire.
          const { html, hole } = (await reader.exportPage({}, ctx)) as {
            html: string;
            hole: string;
          };
          const texts: string[] = [];
          let name = "";
          for (let from: number | undefined = 0; from !== undefined; ) {
            const piece = (await reader.exported(
              { conversation, from },
              ctx,
            )) as ExportPiece;
            texts.push(piece.text);
            name = piece.name;
            from = piece.next;
          }
          const [before = "", after = ""] = html.split(hole);
          const data = await base64(new Blob(texts));
          download(
            new Blob([before, data, after], { type: "text/html" }),
            name,
          );
        })),
  );
  return null;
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
