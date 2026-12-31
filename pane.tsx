/**
 * The chat's tree beside the chat: pi's /tree, drawn with Pi Roam's parts. The
 * rows come ready from the worker (durable/tree.ts); this draws the ones in
 * sight, so a long chat opens as fast as a short one.
 */
import {
  Button,
  ButtonLink,
  Dropdown,
  EmptyState,
  Search,
  Text,
  TextArea,
} from "@earendil-works/elanor-react";
import type { EntryId } from "@earendil-works/pi-durable";
import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
  type Access,
  ChatBubbleIcon,
  ChevronRightIcon,
  ErrorLine,
  ExpandMoreIcon,
  NotAvailable,
  useAction,
  useHeld,
  useMessages,
  useNarrowViewport,
  usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import {
  type SidePartProps,
  TranscriptEntryLink,
} from "@earendil-works/pi-roam/v1/web/transcript";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { fieldKey, focusField, giveBack, onTaken } from "./composer.ts";
import type { MoveAnswer } from "./durable/chat.ts";
import type { TreeFilter, TreeRow, TreeView } from "./durable/tree.ts";
import { foldRows, type Shown } from "./folds.ts";
import { askForTree, onForkAsk, takeForkAsk } from "./fork-ask.ts";
import { messages, showMessages } from "./messages.ts";
import styles from "./pane.module.css";
import { TreeRemote } from "./remote.ts";

/** What the worker's `tree` answers. */
type TreeAnswer = TreeView & {
  readonly stay: boolean;
  readonly exact: boolean;
  readonly filter: TreeFilter;
  readonly skipPrompt: boolean;
  /** The entry a move goes to whose summary is being written. */
  readonly moving: string | null;
};

type Reader = Access<typeof TreeRemote, "read">;
type Mover = Access<typeof TreeRemote, "stop">;

const FILTERS = [
  ["default", "filterDefault"],
  ["no-tools", "filterNoTools"],
  ["user-only", "filterUser"],
  ["labeled-only", "filterLabeled"],
  ["all", "filterAll"],
] as const;

/** One height for every row, so the rows in sight are known without measuring. */
const ROW = { desktop: 28, phone: 44 };
/** Rows drawn above and below the ones in sight. */
const SPARE = 10;
const NONE: ReadonlySet<string> = new Set();
/** The wait after a key in the search. */
const SEARCH_MS = 150;
/** Lines deeper than this would leave no room for the text. */
const MAX_LINES = 8;

export function TreePane({ session, conversation }: SidePartProps<undefined>) {
  const { t } = useMessages(messages);
  const hold = useHeld(TreeRemote, { session }, ["changes"]);
  switch (hold.kind) {
    case "loading":
      return <Text className={styles.note}>{t("loading")}</Text>;
    case "unavailable":
      return <NotAvailable />;
    case "failed":
      return <ErrorLine text={hold.error} />;
    case "ready": {
      const { can, data } = hold.held;
      if (!can.read)
        return <Text className={styles.note}>{t("noAccess")}</Text>;
      return (
        <Tree
          changes={data.changes}
          conversation={conversation}
          key={`${session}/${conversation}`}
          mover={can.stop}
          reader={can.read}
          session={session}
        />
      );
    }
  }
}

interface TreeProps {
  readonly session: SessionId;
  readonly conversation: ConversationKey;
  readonly reader: Reader;
  readonly mover: Mover | undefined;
  readonly changes: number;
}

function Tree({ session, conversation, reader, mover, changes }: TreeProps) {
  const { t } = useMessages(messages);
  const narrow = useNarrowViewport();
  const tabs = useSessionTabs();
  const [filter, setFilter] = useState<TreeFilter>();
  const [typed, setSearch] = useState("");
  const [asked, setAsked] = useState("");
  const [answer, setAnswer] = useState<TreeAnswer>();
  const [selected, setSelected] = useState<string | null>(null);
  /** The row the questions at the foot are about. */
  const [picked, setPicked] = useState<FootProps["row"]>();
  const [said, setSaid] = useState<string>();
  /** The words the chat's box already had, for Copy, when a fork could not put them back. */
  const [copied, setCopied] = useState<string>();
  /** pi's `doubleEscapeAction: "fork"`, or a "/" name: the list to fork from. */
  const [fork, setFork] = useState(() => takeForkAsk(session) === true);
  /** The rows folded, by id. */
  const [folded, setFolded] = useState(NONE);
  const input = useRef<HTMLInputElement>(null);
  const reading = useAction(reader);

  useEffect(() => {
    const timer = setTimeout(() => setAsked(typed), SEARCH_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  // Asked for while this pane is on screen: its own keys, its own list.
  useEffect(() => {
    return onForkAsk(session, (asked) => {
      setFork(asked);
      setPicked(undefined);
      setSelected(null);
      setSaid(undefined);
      setCopied(undefined);
      if (!narrow) input.current?.focus();
    });
  }, [narrow, session]);

  useEffect(() => {
    let current = true;
    // Read again at every change of the chat.
    void changes;
    void reading
      .overlap((ctx) =>
        reader.tree(
          {
            conversation,
            search: asked,
            // The list to fork from is the person's own messages, whatever the filter says.
            ...(fork
              ? { filter: "user-only" as const }
              : filter
                ? { filter }
                : {}),
          },
          ctx,
        ),
      )
      .then((result) => {
        // Cast: `tree` answers a TreeAnswer, `unknown` on the wire.
        if (current && result.kind === "done") {
          setAnswer(result.value as TreeAnswer);
        }
      });
    return () => {
      current = false;
    };
  }, [reader, conversation, asked, filter, fork, changes, reading.overlap]);

  useEffect(() => {
    // A phone would show its keyboard.
    if (!narrow) input.current?.focus();
  }, [narrow]);

  // The box had unsent words when the message was handed over: say so, with Copy.
  useEffect(() => {
    const mine = fieldKey(session, conversation);
    return onTaken((key, text) => {
      if (key !== mine) return;
      setSaid(t("boxTaken"));
      setCopied(text);
    });
  }, [session, conversation, t]);

  const rows = answer?.rows;
  const folds = useMemo(() => foldRows(rows ?? [], folded), [rows, folded]);
  const { shown } = folds;
  const found = folds.indexOf(selected ?? answer?.here ?? "");
  // As in pi: the last row, when the one it stands at is not among them.
  const at = found < 0 ? Math.max(0, shown.length - 1) : found;
  const here = answer?.here ? shown[folds.indexOf(answer.here)] : undefined;
  const time = useNamed();

  // As in pi, other rows come unfolded.
  const search = (words: string) => {
    setSearch(words);
    setFolded(NONE);
  };
  const fold = (id: string, close: boolean) => {
    const next = new Set(folded);
    if (close) next.add(id);
    else next.delete(id);
    setFolded(next);
    // The foot is about its own row, and keeps the keys.
    if (picked) return;
    setSelected(id);
    // The keys go on from here after a press, too.
    if (!narrow) input.current?.focus();
  };

  const moving = answer?.moving ?? undefined;
  // A move goes on without the page that asked for it: any page shows it.
  const asking =
    moving === undefined || picked?.id === moving
      ? picked
      : (rows?.find((row) => row.id === moving) ?? {
          id: moving,
          text: "",
          label: undefined,
        });

  const choose = (row: TreeRow | undefined) => {
    if (!row) return;
    setSelected(row.id);
    setSaid(undefined);
    setCopied(undefined);
    setPicked(row);
  };
  const toChat = () => {
    tabs?.show(tabs.views[0]?.pane ?? tabs.shown);
    focusField(session, conversation);
  };
  const done = (words: string, text?: string) => {
    setPicked(undefined);
    setSelected(null);
    // The new place may not be among the rows found.
    search("");
    setAsked("");
    setSaid(words);
    setCopied(undefined);
    // The fork is done: the next time this pane is drawn it is the whole tree again.
    askForTree(session);
    setFork(false);
    // The person's own words go back into the box, as pi's terminal does. Someone
    // else's unsent words are never taken away: then the pane stays, so the line and
    // its Copy are there to be read, instead of closing over them.
    if (text && !giveBack(session, conversation, text)) {
      setSaid(t("boxTaken"));
      setCopied(text);
      return;
    }
    toChat();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // A button and the foot's own fields keep their keys.
    const own =
      event.target === input.current ||
      (event.target as Element).getAttribute("role") === "tree";
    if (!own || event.nativeEvent.isComposing) return;
    const page = 10;
    const select = (to: number) => setSelected(shown[to]?.row.id ?? null);
    const to = {
      // pi's list goes round at its ends.
      ArrowUp: at === 0 ? shown.length - 1 : at - 1,
      ArrowDown: at === shown.length - 1 ? 0 : at + 1,
      PageUp: Math.max(0, at - page),
      PageDown: Math.min(shown.length - 1, at + page),
    }[event.key];
    const now = shown[at];
    if (to !== undefined) select(to);
    else if ((event.ctrlKey || event.altKey) && event.key === "ArrowLeft") {
      if (now?.fold === "open") fold(now.row.id, true);
      else select(folds.segmentStart(at));
    } else if ((event.ctrlKey || event.altKey) && event.key === "ArrowRight") {
      if (now?.fold === "folded") fold(now.row.id, false);
      else select(folds.segmentEnd(at));
    } else if (event.key === "Enter") choose(now?.row);
    else if (event.key === "Escape") {
      if (typed) search("");
      else toChat();
    } else return;
    event.preventDefault();
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys of the search field and the list in it.
    <div className={styles.pane} data-tree-pane="" onKeyDown={onKeyDown}>
      <div className={styles.bar}>
        <Search
          aria-controls="pc-tree"
          aria-label={t("search")}
          density="compact"
          onValueChange={search}
          placeholder={t("search")}
          ref={input}
          rootClassName={styles.search}
          value={typed}
        />
        {fork ? (
          <Button
            hierarchy="tertiary"
            onClick={() => {
              askForTree(session);
              setPicked(undefined);
              setFolded(NONE);
            }}
          >
            {t("allRows")}
          </Button>
        ) : (
          <FilterPicker
            onPick={(next) => {
              setFilter(next);
              setFolded(NONE);
            }}
            value={answer?.filter ?? filter ?? "default"}
          />
        )}
      </div>
      {answer === undefined ? (
        reading.error ? (
          <ErrorLine text={reading.error} />
        ) : (
          <Text className={styles.note}>{t("loading")}</Text>
        )
      ) : shown.length === 0 ? (
        <EmptyState.Root>
          <EmptyState.Body>
            <EmptyState.Copy>
              <EmptyState.Title level={3}>
                {t(fork ? "forkNothing" : "noEntries")}
              </EmptyState.Title>
            </EmptyState.Copy>
          </EmptyState.Body>
        </EmptyState.Root>
      ) : (
        <Rows
          at={at}
          height={narrow ? ROW.phone : ROW.desktop}
          // Among a few rows picked out, the nearest is not where the chat is.
          here={
            answer.exact || (!asked && answer.filter !== "labeled-only")
              ? here
              : undefined
          }
          inside={here?.row.id !== answer.here}
          onFold={fold}
          onPick={choose}
          rows={shown}
          time={time}
          // Picked out by name, a row says when it got it.
          times={answer.filter === "labeled-only"}
        />
      )}
      {asking && answer ? (
        <Foot
          already={answer.stay && asking.id === answer.here}
          conversation={conversation}
          key={asking.id}
          mover={mover}
          moving={moving === asking.id}
          onBack={() => {
            setPicked(undefined);
            if (!narrow) input.current?.focus();
          }}
          named={time(asking)}
          fork={fork}
          onDone={done}
          onJoin={() => setPicked(asking)}
          reader={reader}
          row={asking}
          session={session}
          skipPrompt={answer.skipPrompt}
        />
      ) : shown.length > 0 ? (
        <div className={styles.status} role="status">
          <span>{said ?? time(shown[at]?.row)}</span>
          {copied === undefined ? null : (
            <Button
              hierarchy="tertiary"
              onClick={() => void navigator.clipboard.writeText(copied)}
            >
              {t("copy")}
            </Button>
          )}
          <span>{t("count", at + 1, shown.length)}</span>
        </div>
      ) : null}
    </div>
  );
}

type When = (row: Pick<TreeRow, "namedAt"> | undefined) => string | undefined;

/** Says when a row got its name: the time alone today, as pi does, else the day too. */
function useNamed(): When {
  const { t, locale } = useMessages(messages);
  return (row) => {
    if (row?.namedAt === undefined) return undefined;
    const at = new Date(row.namedAt);
    const now = new Date();
    const time = at.toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
    });
    if (at.toDateString() === now.toDateString()) return t("named", time);
    const day = at.toLocaleDateString(locale, {
      day: "numeric",
      month: "short",
      ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    });
    return t("named", `${day}, ${time}`);
  };
}

/** Only the rows in sight, at their places in a list of the full height. */
function Rows({
  rows,
  here,
  inside,
  at,
  height,
  time,
  times,
  onPick,
  onFold,
}: {
  readonly rows: readonly Shown[];
  /** The row the chat stands at, or the folded one over it. */
  readonly here: Shown | undefined;
  readonly inside: boolean;
  readonly at: number;
  readonly height: number;
  readonly time: When;
  /** Each row shows when it got its name. */
  readonly times: boolean;
  readonly onPick: (row: TreeRow) => void;
  readonly onFold: (id: string, close: boolean) => void;
}) {
  const { t } = useMessages(messages);
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, size: 600 });
  const placed = useRef<number>(undefined);

  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const read = () =>
      setView({ top: element.scrollTop, size: element.clientHeight });
    const observer = new ResizeObserver(read);
    observer.observe(element);
    read();
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const top = at * height;
    if (placed.current === undefined) {
      // The first time, the point the chat stands at is in the middle.
      element.scrollTop = top - (element.clientHeight - height) / 2;
    } else if (placed.current !== at) {
      if (top < element.scrollTop) element.scrollTop = top;
      else if (top + height > element.scrollTop + element.clientHeight) {
        element.scrollTop = top + height - element.clientHeight;
      }
    }
    placed.current = at;
  }, [at, height]);

  const from = Math.max(0, Math.floor(view.top / height) - SPARE);
  const to = Math.min(
    rows.length,
    Math.ceil((view.top + view.size) / height) + SPARE,
  );
  // One root folds with the keys only, as in pi: that is the whole chat.
  const roots = rows.filter(({ row }) => row.above === null).length;
  const cell = ({ row, fold }: Shown) =>
    row.lines === "" && fold && (roots > 1 || fold === "folded")
      ? " "
      : row.lines;
  return (
    <div
      aria-activedescendant={
        rows[at] ? `pc-tree-${rows[at].row.id}` : undefined
      }
      aria-label={t("title")}
      className={styles.rows}
      id="pc-tree"
      onScroll={({ currentTarget }) =>
        setView({
          top: currentTarget.scrollTop,
          size: currentTarget.clientHeight,
        })
      }
      ref={box}
      role="tree"
      tabIndex={0}
    >
      <div
        className={styles.all}
        role="presentation"
        style={{ blockSize: rows.length * height }}
      >
        {rows.slice(from, to).map(({ row, fold, hides }, i) => (
          // biome-ignore lint/a11y/useKeyWithClickEvents: the pane takes the keys.
          <div
            aria-current={row === here?.row && !inside ? "true" : undefined}
            aria-expanded={fold ? fold === "open" : undefined}
            aria-level={row.lines.length + 1}
            aria-posinset={from + i + 1}
            aria-selected={from + i === at}
            aria-setsize={rows.length}
            className={styles.row}
            data-kind={row.kind}
            data-on={row.on ? "" : undefined}
            data-tree-row={row.id}
            id={`pc-tree-${row.id}`}
            key={row.id}
            onClick={() => onPick(row)}
            role="treeitem"
            style={{ blockSize: height, insetBlockStart: (from + i) * height }}
            tabIndex={-1}
            title={row.text}
          >
            <Lines lines={cell({ row, fold, hides })}>
              {fold ? (
                <button
                  aria-label={t(fold === "open" ? "fold" : "unfold")}
                  className={styles.fold}
                  data-tree-fold={fold}
                  onClick={(event) => {
                    event.stopPropagation();
                    onFold(row.id, fold === "open");
                  }}
                  // A press leaves the keys where they are.
                  onMouseDown={(event) => event.preventDefault()}
                  tabIndex={-1}
                  title={t(fold === "open" ? "fold" : "unfold")}
                  type="button"
                >
                  {fold === "open" ? <ExpandMoreIcon /> : <ChevronRightIcon />}
                </button>
              ) : null}
            </Lines>
            <span aria-hidden className={styles.dot} />
            {row.label ? (
              <span
                className={styles.label}
                title={[row.label, time(row)].filter(Boolean).join("\n")}
              >
                [{row.label}]
              </span>
            ) : null}
            <Lead kind={row.kind} />
            <span className={styles.text}>{row.text}</span>
            {hides > 0 ? (
              <span className={styles.hides}>{t("hides", hides)}</span>
            ) : null}
            {times && row.namedAt !== undefined ? (
              <span className={styles.hides}>{time(row)}</span>
            ) : null}
            {row === here?.row ? (
              <span className={styles.here}>
                {t(inside ? "within" : "here")}
              </span>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Who a row is by, in pi's words; the other rows say it in their text. */
function Lead({ kind }: { readonly kind: TreeRow["kind"] }) {
  const { t } = useMessages(messages);
  if (kind === "other") return null;
  const word = kind === "error" ? "assistant" : kind;
  return <span className={styles.lead}>{t(word)}</span>;
}

/**
 * The branch lines left of a row; of a very deep one, the nearest ones. The
 * last one, at the row itself, holds what folds it.
 */
function Lines({
  lines,
  children,
}: {
  readonly lines: string;
  readonly children: ReactNode;
}) {
  // Two at a time: the lines stand at every other place, and stay in line so.
  const cut = 2 * Math.ceil(Math.max(0, lines.length - MAX_LINES) / 2);
  const shown = [...lines].slice(cut);
  return shown.map((line, i) => {
    const mark = i === shown.length - 1 ? children : null;
    return (
      <span
        aria-hidden={mark ? undefined : true}
        className={styles.line}
        data-line={line}
        key={i}
      >
        {mark}
      </span>
    );
  });
}

function FilterPicker({
  value,
  onPick,
}: {
  readonly value: TreeFilter;
  readonly onPick: (filter: TreeFilter) => void;
}) {
  const { t } = useMessages(messages);
  const popup = usePopup();
  const items = FILTERS.map(([filter, title]) => ({
    value: filter,
    label: t(title),
  }));
  return (
    <Dropdown.Root<TreeFilter>
      items={items}
      onOpenChange={popup.onOpenChange}
      onValueChange={(next) => {
        if (next !== null) onPick(next);
      }}
      open={popup.open}
      value={value}
    >
      <Dropdown.Trigger
        aria-label={t("filter")}
        className={styles.filter}
        data-tree-filter={value}
      >
        <Dropdown.Value />
        <Dropdown.Icon />
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Positioner>
          <Dropdown.Popup>
            <Dropdown.List>
              {items.map((item) => (
                <Dropdown.Item key={item.value} value={item.value}>
                  <Dropdown.ItemText>{item.label}</Dropdown.ItemText>
                  <Dropdown.ItemIndicator />
                </Dropdown.Item>
              ))}
            </Dropdown.List>
          </Dropdown.Popup>
        </Dropdown.Positioner>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

interface FootProps {
  readonly row: Pick<TreeRow, "id" | "text" | "label" | "namedAt"> &
    Partial<TreeRow>;
  /** When it got its name, in words. */
  readonly named: string | undefined;
  readonly session: SessionId;
  readonly conversation: ConversationKey;
  readonly reader: Reader;
  readonly mover: Mover | undefined;
  /** A move to it is under way, whoever asked for it. */
  readonly moving: boolean;
  /** The chat stands there: nothing to ask. */
  readonly already: boolean;
  readonly skipPrompt: boolean;
  /** The list to fork from: one choice, no summary. */
  readonly fork: boolean;
  readonly onBack: () => void;
  readonly onDone: (words: string, text?: string) => void;
  /** It shows a move another page asked for, and keeps its end on screen. */
  readonly onJoin: () => void;
}

/** Pi Roam's own link to a message: it only shows the place, nothing is written. */
function Show({
  session,
  conversation,
  row,
}: Pick<FootProps, "session" | "conversation" | "row">) {
  const { t } = useMessages(showMessages);
  if (row.drawn === undefined) return null;
  const { entry, side } = row.drawn;
  return (
    <TranscriptEntryLink
      conversation={conversation}
      entry={entry as EntryId}
      session={session}
    >
      {(href) => (
        <div className={styles.show}>
          <ButtonLink
            className={styles.choice}
            // A second press goes there again.
            data-pi-roam-reactivate=""
            data-tree-show=""
            hierarchy="secondary"
            href={href}
            iconStart={<ChatBubbleIcon />}
            semantic="neutral"
          >
            {t(side ?? "show")}
          </ButtonLink>
        </div>
      )}
    </TranscriptEntryLink>
  );
}

type Step = "ask" | "instructions" | "name";

/** What to do with the row picked: pi's question, its copy and its name. */
function Foot(props: FootProps) {
  const { row, conversation, reader, mover, already, skipPrompt, fork } = props;
  const { t } = useMessages(messages);
  const [step, setStep] = useState<Step>("ask");
  const [words, setWords] = useState("");
  const [note, setNote] = useState<string>();
  const [summarizing, setSummarizing] = useState(false);
  const moving = useAction(mover);
  const stopping = useAction(mover);
  const small = useAction(reader);
  const first = useRef<HTMLButtonElement>(null);
  const at = { conversation, id: row.id };

  // Enter picked the row: the next Enter takes pi's first choice.
  useEffect(() => {
    if (step === "ask") first.current?.focus();
  }, [step]);

  const wait = async (
    summary: boolean,
    call: (ctx: Context) => Promise<unknown>,
  ) => {
    setSummarizing(summary);
    setNote(undefined);
    const result = await moving.run(call);
    if (result.kind === "busy") return;
    setSummarizing(false);
    if (result.kind !== "done") return;
    // Cast: both calls answer a MoveAnswer, `unknown` on the wire.
    const answer = result.value as MoveAnswer | null;
    // It had ended before this page asked.
    if (!answer) return props.onBack();
    switch (answer.kind) {
      case "moved":
        return props.onDone(t(fork ? "forked" : "moved"), answer.text);
      case "already":
        return props.onDone(t("already"), answer.text);
      case "cancelled":
        return setNote(t("cancelled"));
      case "failed":
        return setNote(t("failed", answer.error));
      case "refused":
        return setNote(t(answer.why === "moving" ? "underWay" : answer.why));
    }
  };
  const go = async (summarize: boolean, instructions?: string) => {
    if (!mover) return;
    await wait(summarize, (ctx) =>
      mover.goTo(
        { ...at, summarize, ...(instructions ? { instructions } : {}) },
        ctx,
      ),
    );
  };
  // Asked for on another page, or before this one was loaded again.
  const join = useEffectEvent(() => {
    // The page that asked has its answer coming.
    if (mover && !moving.pending) {
      props.onJoin();
      void wait(true, (ctx) => mover.moveEnd({ conversation }, ctx));
    }
  });
  useEffect(() => {
    if (props.moving) join();
  }, [props.moving]);
  const copy = async () => {
    const result = await small.run(async (ctx) => {
      const text = await reader.text(at, ctx);
      if (typeof text !== "string") return false;
      await navigator.clipboard.writeText(text);
      return true;
    });
    if (result.kind === "done") setNote(t(result.value ? "copied" : "noText"));
  };
  const save = async () => {
    const result = await moving.run((ctx) =>
      mover?.setLabel({ ...at, label: words }, ctx),
    );
    if (result.kind === "done") props.onBack();
  };
  const back = () => {
    if (summarizing) {
      void stopping.run((ctx) => mover?.cancelMove({ conversation }, ctx));
    } else if (step === "ask") props.onBack();
    else setStep("ask");
  };

  const choice = (
    title: string,
    run: () => void,
    more?: { first?: boolean },
  ): ReactNode => (
    <Button
      className={styles.choice}
      disabled={!mover || moving.pending}
      hierarchy="secondary"
      onClick={run}
      ref={more?.first ? first : undefined}
    >
      {title}
    </Button>
  );

  return (
    <section
      aria-label={row.text}
      className={styles.foot}
      data-tree-foot={step}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        back();
      }}
    >
      <p className={styles.picked}>{row.text}</p>
      {props.named ? <Text className={styles.note}>{props.named}</Text> : null}
      {step === "ask" && !moving.pending ? (
        <Show conversation={conversation} row={row} session={props.session} />
      ) : null}
      {fork && !already && step === "ask" ? (
        <Text className={styles.note}>{t("forkQuestion")}</Text>
      ) : null}
      {moving.pending ? (
        <div className={styles.choices}>
          <Text className={styles.note} role="status">
            {t(summarizing ? "summarizing" : "moving")}
          </Text>
          {summarizing ? (
            <Button hierarchy="tertiary" onClick={back}>
              {t("cancel")}
            </Button>
          ) : null}
        </div>
      ) : step === "ask" ? (
        <>
          {fork ? (
            <div className={styles.choices}>
              {choice(t("forkHere"), () => void go(false), { first: true })}
            </div>
          ) : already ? (
            <Text className={styles.note}>{t("already")}</Text>
          ) : skipPrompt ? (
            <div className={styles.choices}>
              {choice(t("goHere"), () => void go(false), { first: true })}
            </div>
          ) : (
            <>
              <Text className={styles.question}>{t("question")}</Text>
              <div className={styles.choices}>
                {choice(t("noSummary"), () => void go(false), { first: true })}
                {choice(t("summarize"), () => void go(true))}
                {choice(t("summarizeCustom"), () => {
                  setWords("");
                  setStep("instructions");
                })}
              </div>
            </>
          )}
          <div className={styles.small}>
            <Button hierarchy="tertiary" onClick={() => void copy()}>
              {t("copy")}
            </Button>
            {mover ? (
              <Button
                hierarchy="tertiary"
                onClick={() => {
                  setWords(row.label ?? "");
                  setStep("name");
                }}
              >
                {t("name")}
              </Button>
            ) : null}
            <Button hierarchy="tertiary" onClick={back}>
              {t("close")}
            </Button>
          </div>
        </>
      ) : (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            void (step === "name" ? save() : go(true, words.trim()));
          }}
        >
          <TextArea
            aria-label={t(step === "name" ? "nameLabel" : "instructions")}
            autoFocus
            onKeyDown={(event) => {
              // pi's editor sends with Enter.
              if (event.key !== "Enter" || event.shiftKey) return;
              if (event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
            onValueChange={(value) => setWords(value)}
            placeholder={t(step === "name" ? "nameLabel" : "instructions")}
            rows={step === "name" ? 1 : 3}
            value={words}
          />
          <div className={styles.small}>
            <Button hierarchy="primary" type="submit">
              {t(step === "name" ? "save" : "summarize")}
            </Button>
            <Button hierarchy="tertiary" onClick={back}>
              {t("back")}
            </Button>
          </div>
        </form>
      )}
      {note ? (
        <Text className={styles.note} role="status">
          {note}
        </Text>
      ) : null}
      {moving.error ? <ErrorLine text={moving.error} /> : null}
      {stopping.error ? <ErrorLine text={stopping.error} /> : null}
      {small.error ? <ErrorLine text={small.error} /> : null}
    </section>
  );
}
