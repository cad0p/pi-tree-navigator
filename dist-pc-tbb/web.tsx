/**
 * Pi Roam's page: the tree beside the chat, a mark where the chat went to
 * another point, and one quiet line for each other entry a person should see.
 */
import { Markdown } from "@earendil-works/elanor-markdown/react";
import { Marker } from "@earendil-works/elanor-react";
import type { Entry } from "@earendil-works/pi-durable";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { command, HistoryIcon } from "@earendil-works/pi-roam/v1/web";
import * as transcript from "@earendil-works/pi-roam/v1/web/transcript";
import {
  composerPart,
  type EntryRendererProps,
  entryRenderer,
  SessionParts,
  sidePart,
  toolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useState } from "react";
import { FieldPart } from "./composer.ts";
import { TreePaneToken } from "./contract.web.ts";
import { ForkFrom, OpenTree, TreeCommands } from "./double-escape.tsx";
import { ExportChat, ExportChatAs, ExportPart } from "./export.tsx";
import styles from "./line.module.css";
import { messages, showMessages } from "./messages.ts";
import { TreePane } from "./pane.tsx";
import { navigateTreePlugin } from "./plugin.ts";
import { TurnAction, type TurnEndPlace } from "./turn-action.tsx";

/** What the base's end-of-turn slot takes (Pi Roam's `TurnAction`, pc-tenant patch 0251). */
interface TurnSlot {
  readonly part: string;
  readonly of: (place: TurnEndPlace) => ReactNode;
}

/**
 * Every kind the extension writes (KINDS in durable/mirror.ts, which a browser
 * facet must not import). A kind without a renderer is drawn as a message.
 */
const KINDS = [
  "tree.label",
  "tree.note",
  "tree.message",
  "tree.edit",
  "tree.start",
  "tree.again",
  "tree.notice",
] as const;

/** The data of durable/lines.ts. */
interface LineData {
  readonly line?: {
    readonly text: string;
    readonly level: string;
    readonly more?: string;
  };
}

/** An entry with nothing for a person: its row goes too, padding included. */
function None() {
  return <span className={styles.none} />;
}

function Line({ entry }: EntryRendererProps<never>) {
  const line = (entry.data as LineData | undefined)?.line;
  if (!line) return <None />;
  if (line.more === undefined)
    return (
      <p className={styles.line} data-level={line.level}>
        {line.text}
      </p>
    );
  return (
    <details className={styles.line} data-level={line.level}>
      <summary>{line.text}</summary>
      <div className={styles.more}>
        <Markdown text={line.more} />
      </div>
    </details>
  );
}

/** The jump itself, drawn as Pi Roam's own "Context compacted": a press shows the summary. */
function Jump({ entry }: EntryRendererProps<never>) {
  const [open, setOpen] = useState(false);
  const line = (entry.data as LineData | undefined)?.line;
  if (!line) return <None />;
  if (line.more === undefined) {
    return (
      <Marker.Root placement="center">
        <Marker.Label className={styles.mark}>
          <HistoryIcon />
          {line.text}
        </Marker.Label>
      </Marker.Root>
    );
  }
  return (
    <>
      <Marker.Root placement="center">
        <Marker.Label
          className={styles.mark}
          render={
            <button
              type="button"
              className={styles.jump}
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            />
          }
        >
          <HistoryIcon />
          {line.text}
        </Marker.Label>
      </Marker.Root>
      {open ? (
        <div className={styles.more}>
          <Markdown text={line.more} />
        </div>
      ) : null}
    </>
  );
}

/** Rewinds written before 2026-12-24, by the plugin this one replaces. */
function OldRewind({ entry }: EntryRendererProps<never>) {
  const anchor = (entry.data as { anchor?: unknown } | undefined)?.anchor;
  return <p className={styles.line}>Rewound to {String(anchor)}.</p>;
}

export default defineFacet((_host, self) => {
  // The hidden call behind a summary or an answer (hideReply in
  // durable/mirror.ts) has the reply in its arguments. Drawn as nothing.
  toolCard(self, "navigate_tree", {
    standalone: (args) => args.kind === "object" && "content" in args.value,
    item: None,
  });
  for (const kind of KINDS) {
    entryRenderer(self, { kind } as unknown as Entry<never>, Line);
  }
  for (const kind of ["tree.rewind", "tree.move"]) {
    entryRenderer(self, { kind } as unknown as Entry<never>, Jump);
  }
  entryRenderer(
    self,
    { kind: "pc.rewind" } as unknown as Entry<never>,
    OldRewind,
  );
  self.contribute(SessionParts, [
    sidePart({
      token: TreePaneToken,
      title: messages.message("title"),
      icon: HistoryIcon,
      component: TreePane,
      commands: TreeCommands,
    }),
  ]);
  // "Go back here" beside the end of every turn: the pane's own move, where the person is reading (pc-tenant patch
  // 0251). A Pi Roam without that slot draws no button and nothing here fails: it is the one call into a patched base.
  const turnAction = (
    transcript as unknown as {
      turnAction?: (self: unknown, action: TurnSlot) => void;
    }
  ).turnAction;
  if (typeof turnAction === "function") {
    turnAction(self, {
      part: navigateTreePlugin.id("go-back"),
      of: (place) => <TurnAction {...place} />,
    });
  }
  command(self, OpenTree);
  command(self, ForkFrom);
  command(self, ExportChat);
  command(self, ExportChatAs);
  composerPart(self, {
    slot: "below",
    part: navigateTreePlugin.id("field"),
    component: FieldPart,
  });
  composerPart(self, {
    slot: "below",
    part: navigateTreePlugin.id("export"),
    component: ExportPart,
  });
  // One contribution: a registry takes only one from a facet.
  self.contribute(Translations, [
    ...messages.translations,
    ...showMessages.translations,
  ]);
});
