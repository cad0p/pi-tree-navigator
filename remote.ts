/** What the tree pane asks of a session's worker. */
import {
  bool,
  int,
  method,
  nul,
  obj,
  oneOf,
  opt,
  Session,
  SessionId,
  str,
  union,
  unknown,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { navigateTreePlugin } from "./plugin.ts";

/** pi's treeFilterMode, as durable/tree.ts has it; a page must not import that. */
export const Filter = oneOf(
  "default",
  "no-tools",
  "user-only",
  "labeled-only",
  "all",
);

const TEXT_MAX = 20_000;
const At = { conversation: ConversationKey, id: str({ max: 100 }) };

/** `exportPage`'s answer: what goes where each hole stands. */
export interface PageAnswer {
  readonly html: string;
  /** The session's. */
  readonly hole: string;
  /** For what Pi Roam adds (export-more.ts). */
  readonly moreHole: string;
}

export const TreeRemote = navigateTreePlugin.remote("tree", {
  version: 1,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  state: {
    /** Goes up when a chat's tree may have other rows. */
    changes: int({ min: 0 }),
    /** pi's doubleEscapeAction setting. */
    doubleEscape: oneOf("tree", "fork", "none"),
  },
  methods: {
    /** The rows (`TreeAnswer`); without a filter, the person's own one. */
    tree: method(
      obj({
        conversation: ConversationKey,
        filter: opt(Filter),
        search: str({ max: 1_000 }),
      }),
      unknown(),
    ),
    /**
     * Where the chat stands (`{here}`): the tree's own `here`, as the
     * transcript names entries (a Durable entry id), or null while the tree
     * shows no place.
     */
    place: method(
      obj({ conversation: ConversationKey }),
      obj({ here: union([str({ max: 100 }), nul()]) }),
    ),
    /** The full text of an entry; null when it has none. */
    text: method(obj(At), unknown()),
    /** pi's export page (`PageAnswer`). */
    exportPage: method(obj({}), unknown()),
    /** A piece of the chat for a download (`ExportAsk`, `ExportPiece`). */
    exported: method(
      obj({
        conversation: ConversationKey,
        jsonl: bool(),
        from: opt(
          obj({
            leaf: union([str({ max: 100 }), nul()]),
            end: int({ min: 0 }),
            entry: int({ min: 0 }),
            at: int({ min: 0 }),
            size: opt(int({ min: 0 })),
          }),
        ),
      }),
      unknown(),
    ),
    /** Go to an entry (`MoveAnswer`), stopping a running answer first. */
    goTo: method(
      obj({
        ...At,
        summarize: bool(),
        instructions: opt(str({ max: TEXT_MAX })),
      }),
      unknown(),
    ),
    /** How the move with a summary that is under way ends; null without one. */
    moveEnd: method(obj({ conversation: ConversationKey }), unknown()),
    /** Stop that summary: the chat stays where it is. */
    cancelMove: method(obj({ conversation: ConversationKey }), bool()),
    /** Name an entry; an empty name takes it away. */
    setLabel: method(obj({ ...At, label: str({ max: 200 }) }), bool()),
  },
  // The names of the session's own rights: who reads the chat sees its tree,
  // and who may stop the agent may take the chat back.
  ticks: {
    read: {
      gives: [
        "changes",
        "doubleEscape",
        "tree",
        "place",
        "text",
        "exportPage",
        "exported",
      ],
    },
    stop: { gives: ["goTo", "moveEnd", "cancelMove", "setLabel"] },
  },
});
