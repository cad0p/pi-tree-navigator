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
import {
  Component,
  type ReactNode,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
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
  readonly line?: DrawnLine;
  /** pi's own entry, as dataOf() keeps it beside the line: `customType` is the name the line was written under. */
  readonly pi?: { readonly customType?: unknown };
}

/** A line's data as pi-tree-navigator stores it (durable/lines.ts). */
interface DrawnLine {
  readonly text: string;
  readonly level: string;
  readonly more?: string;
}

/** One plugin's way of drawing its own lines (pc-napkin's drawing-door.ts: the same shape, the same symbol). */
interface Drawing {
  draw(line: DrawnLine): ReactNode;
  mine?(text: string): boolean;
}

/** The page's one door: the drawings by name, this page's listeners, and the version they are told about. */
interface DrawingDoor {
  readonly drawings: ReadonlyMap<string, Drawing>;
  readonly listeners: Set<() => void>;
  version: number;
}

/**
 * A LINE MAY HAVE ITS OWN DRAWING (Pier, 2027-01-02). Every line here is drawn the same way — its first line
 * folded, the rest as Markdown — but a plugin whose line says something else (pc-napkin's vault text, kept for it
 * after a jump back) asks to be drawn by that plugin instead, by the NAME its worker gave the line. The map and its
 * listeners live on the page, and BOTH SIDES BUILD THE SAME LITTLE OBJECT: pc-napkin's drawing-door.ts has a copy of
 * this shape under the same Symbol.for, because no plugin may import another — Pi Roam builds each facet alone, in no
 * order it promises. Whoever loads first makes the door, the other finds it, and a plugin that brings its drawing
 * while this page is open tells every listener, so a line drawn before it is drawn again rather than left with the
 * fallback for good.
 */
const DRAWINGS = Symbol.for("pi-tree-navigator.drawings");

function drawingDoor(): DrawingDoor {
  const page = globalThis as unknown as Record<symbol, DrawingDoor | undefined>;
  const made = page[DRAWINGS];
  if (made !== undefined) return made;
  const door: DrawingDoor = {
    drawings: new Map(),
    listeners: new Set(),
    version: 0,
  };
  page[DRAWINGS] = door;
  return door;
}

/** The drawings there are now; the page draws its lines again when one arrives. */
function useDrawings(): ReadonlyMap<string, Drawing> {
  const version = useSyncExternalStore(
    (told) => {
      const door = drawingDoor();
      door.listeners.add(told);
      return () => void door.listeners.delete(told);
    },
    () => drawingDoor().version,
  );
  return useMemo(() => drawingDoor().drawings, [version]);
}

/** The drawing a line gets: the one made under its name, else the first that says the text is its own. */
function drawingOf(
  drawings: ReadonlyMap<string, Drawing>,
  name: unknown,
  whole: string,
): Drawing | undefined {
  if (typeof name === "string") {
    const named = drawings.get(name);
    if (named !== undefined) return named;
  }
  for (const each of drawings.values())
    if (each.mine?.(whole) === true) return each;
  return undefined;
}

/**
 * A line's text as the fold shows it: the line's own label is the first line, so a body that starts with it says
 * nothing twice (Pier read "From the vault as it is now, in place of any older version above:" under the same words).
 */
function bodyOf(line: DrawnLine): string | undefined {
  if (line.more === undefined) return undefined;
  const cut = line.more.indexOf("\n");
  if (cut < 0 || line.more.slice(0, cut).trim() !== line.text.trim())
    return line.more;
  return line.more.slice(cut + 1).replace(/^\s*\n/, "");
}

/** An entry with nothing for a person: its row goes too, padding included. */
function None() {
  return <span className={styles.none} />;
}

function Line({ entry }: EntryRendererProps<never>) {
  const data = entry.data as LineData | undefined;
  const line = data?.line;
  const drawings = useDrawings();
  if (!line) return <None />;
  // A line of a plugin that draws its own: its look, whole (its own fold included), and this page's not at all.
  // WHICH DRAWING IT IS, AND THE DRAWING ITSELF, ARE BOTH INSIDE THE WALL (Drawn): asking a plugin's drawing
  // whether a text is its own runs its code (Drawing.mine), and code that throws must cost this line its look, never
  // the transcript.
  return (
    <DrawingKept
      key={line.more ?? line.text}
      fallback={<FoldLine line={line} />}
    >
      <Drawn
        drawings={drawings}
        name={data?.pi?.customType}
        fallback={<FoldLine line={line} />}
        line={line}
      />
    </DrawingKept>
  );
}

/** A line's own look, for one this page draws itself or a plugin's drawing that cannot: its first line folded. */
function FoldLine({ line }: { readonly line: DrawnLine }) {
  if (line.more === undefined)
    return (
      <p className={styles.line} data-level={line.level}>
        {line.text}
      </p>
    );
  const body = bodyOf(line);
  return (
    <details className={styles.line} data-level={line.level}>
      <summary>{line.text}</summary>
      {body === undefined || body === "" ? null : (
        <div className={styles.more}>
          <Markdown text={body} />
        </div>
      )}
    </details>
  );
}

/**
 * The drawing this line gets — looked up, then made — inside its own wall (below), so a throw is that line's and no
 * other's: both the lookup (`mine`, a plugin's code) and the drawing are the plugin's.
 */
function Drawn(props: {
  readonly drawings: ReadonlyMap<string, Drawing>;
  readonly name: unknown;
  readonly line: DrawnLine;
  readonly fallback: ReactNode;
}) {
  const drawing = drawingOf(
    props.drawings,
    props.name,
    props.line.more ?? props.line.text,
  );
  if (drawing === undefined) return props.fallback;
  const drawn = drawing.draw(props.line);
  return drawn === undefined ? props.fallback : drawn;
}

/**
 * WHATEVER A PLUGIN'S DRAWING DOES, THE CHAT STANDS: a drawing that throws — a plugin whose code changed under an open
 * page, a page that cannot find it any more — shows this line's own look in its place, never a blank row and never the
 * transcript's end. This covers the lookup as well as the drawing (Drawn): `mine` is the plugin's code too. The `key`
 * above is the line's text, so a drawing that arrives later is tried afresh.
 */
class DrawingKept extends Component<
  { readonly fallback: ReactNode; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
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
