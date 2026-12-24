/** Pi Roam's page: one quiet line for each entry a person should see. */
import { Markdown } from "@earendil-works/elanor-markdown/react";
import type { Entry } from "@earendil-works/pi-durable";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import {
  type EntryRendererProps,
  entryRenderer,
} from "@earendil-works/pi-roam/v1/web/transcript";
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
  "tree.rewind",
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

function Line({ entry }: EntryRendererProps<never>) {
  const line = (entry.data as LineData | undefined)?.line;
  if (!line) return null;
  if (line.more === undefined) return <p className={styles.line}>{line.text}</p>;
  return (
    <details className={styles.line}>
      <summary>{line.text}</summary>
      <div className={styles.more}>
        <Markdown text={line.more} />
      </div>
    </details>
  );
}

/** Rewinds written before 2026-12-24, by the plugin this one replaces. */
function OldRewind({ entry }: EntryRendererProps<never>) {
  const anchor = (entry.data as { anchor?: unknown } | undefined)?.anchor;
  return <p className={styles.line}>Rewound to {String(anchor)}.</p>;
}

export default defineFacet((_host, self) => {
  for (const kind of KINDS) {
    entryRenderer(self, { kind } as unknown as Entry<never>, Line);
  }
  entryRenderer(self, { kind: "pc.rewind" } as unknown as Entry<never>, OldRewind);
});
