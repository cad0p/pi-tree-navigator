/**
 * Pi Roam's page: a mark where the chat jumped back, and one quiet line for each
 * other entry a person should see.
 */
import { Markdown } from "@earendil-works/elanor-markdown/react";
import { Marker } from "@earendil-works/elanor-react";
import type { Entry } from "@earendil-works/pi-durable";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { HistoryIcon } from "@earendil-works/pi-roam/v1/web";
import {
  type EntryRendererProps,
  entryRenderer,
  toolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import styles from "./line.module.css";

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
    return <p className={styles.line}>{line.text}</p>;
  return (
    <details className={styles.line}>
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
  return (
    <>
      <Marker.Root placement="center">
        <Marker.Label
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
      {open && line.more ? (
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
  entryRenderer(self, { kind: "tree.rewind" } as unknown as Entry<never>, Jump);
  entryRenderer(
    self,
    { kind: "pc.rewind" } as unknown as Entry<never>,
    OldRewind,
  );
});
