/**
 * The chat's tree beside the chat: pi's /tree, drawn with Pi Roam's parts. The
 * rows come ready from the worker (durable/tree.ts); this draws the ones in
 * sight, so a long chat opens as fast as a short one.
 */
import {
  Button,
  Dropdown,
  EmptyState,
  Search,
  Text,
  TextArea,
} from "@earendil-works/elanor-react";
import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
  type Access,
  ErrorLine,
  NotAvailable,
  useAction,
  useHeld,
  useMessages,
  useNarrowViewport,
  usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { focusField, giveBack } from "./composer.ts";
import type { MoveAnswer } from "./durable/chat.ts";
import type { TreeFilter, TreeRow, TreeView } from "./durable/tree.ts";
import { messages } from "./messages.ts";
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
  const [search, setSearch] = useState("");
  const [asked, setAsked] = useState("");
  const [answer, setAnswer] = useState<TreeAnswer>();
  const [selected, setSelected] = useState<string | null>(null);
  /** The row the questions at the foot are about. */
  const [picked, setPicked] = useState<FootProps["row"]>();
  const [said, setSaid] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const reading = useAction(reader);

  useEffect(() => {
    const timer = setTimeout(() => setAsked(search), SEARCH_MS);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let current = true;
    // Read again at every change of the chat.
    void changes;
    void reading
      .overlap((ctx) =>
        reader.tree(
          { conversation, search: asked, ...(filter ? { filter } : {}) },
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
  }, [reader, conversation, asked, filter, changes, reading.overlap]);

  useEffect(() => {
    // A phone would show its keyboard.
    if (!narrow) input.current?.focus();
  }, [narrow]);

  const rows = answer?.rows ?? [];
  const found = rows.findIndex((row) => row.id === (selected ?? answer?.here));
  // As in pi: the last row, when the one it stands at is not among them.
  const at = found < 0 ? Math.max(0, rows.length - 1) : found;

  const moving = answer?.moving ?? undefined;
  // A move goes on without the page that asked for it: any page shows it.
  const asking =
    moving === undefined || picked?.id === moving
      ? picked
      : (rows.find((row) => row.id === moving) ?? {
          id: moving,
          text: "",
          label: undefined,
        });

  const choose = (row: TreeRow | undefined) => {
    if (!row) return;
    setSelected(row.id);
    setSaid(undefined);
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
    setSearch("");
    setAsked("");
    setSaid(words);
    if (text) giveBack(session, conversation, text);
    toChat();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // A button and the foot's own fields keep their keys.
    const own =
      event.target === input.current ||
      (event.target as Element).getAttribute("role") === "tree";
    if (!own || event.nativeEvent.isComposing) return;
    const page = 10;
    const to = {
      // pi's list goes round at its ends.
      ArrowUp: at === 0 ? rows.length - 1 : at - 1,
      ArrowDown: at === rows.length - 1 ? 0 : at + 1,
      PageUp: Math.max(0, at - page),
      PageDown: Math.min(rows.length - 1, at + page),
    }[event.key];
    if (to !== undefined) setSelected(rows[to]?.id ?? null);
    else if (event.key === "Enter") choose(rows[at]);
    else if (event.key === "Escape") {
      if (search) setSearch("");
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
          onValueChange={setSearch}
          placeholder={t("search")}
          ref={input}
          rootClassName={styles.search}
          value={search}
        />
        <FilterPicker
          onPick={setFilter}
          value={answer?.filter ?? filter ?? "default"}
        />
      </div>
      {answer === undefined ? (
        reading.error ? (
          <ErrorLine text={reading.error} />
        ) : (
          <Text className={styles.note}>{t("loading")}</Text>
        )
      ) : rows.length === 0 ? (
        <EmptyState.Root>
          <EmptyState.Body>
            <EmptyState.Copy>
              <EmptyState.Title level={3}>{t("noEntries")}</EmptyState.Title>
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
              ? answer.here
              : null
          }
          onPick={choose}
          rows={rows}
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
          onDone={done}
          onJoin={() => setPicked(asking)}
          reader={reader}
          row={asking}
          skipPrompt={answer.skipPrompt}
        />
      ) : rows.length > 0 ? (
        <div className={styles.status} role="status">
          <span>{said}</span>
          <span>{t("count", at + 1, rows.length)}</span>
        </div>
      ) : null}
    </div>
  );
}

/** Only the rows in sight, at their places in a list of the full height. */
function Rows({
  rows,
  here,
  at,
  height,
  onPick,
}: {
  readonly rows: readonly TreeRow[];
  readonly here: string | null;
  readonly at: number;
  readonly height: number;
  readonly onPick: (row: TreeRow) => void;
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
  return (
    <div
      aria-activedescendant={rows[at] ? `pc-tree-${rows[at].id}` : undefined}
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
        {rows.slice(from, to).map((row, i) => (
          // biome-ignore lint/a11y/useKeyWithClickEvents: the pane takes the keys.
          <div
            aria-current={row.id === here ? "true" : undefined}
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
            <Lines lines={row.lines} />
            <span aria-hidden className={styles.dot} />
            {row.label ? (
              <span className={styles.label}>[{row.label}]</span>
            ) : null}
            <Lead kind={row.kind} />
            <span className={styles.text}>{row.text}</span>
            {row.id === here ? (
              <span className={styles.here}>{t("here")}</span>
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

/** The branch lines left of a row; of a very deep one, the nearest ones. */
function Lines({ lines }: { readonly lines: string }) {
  const shown = [...lines].slice(-MAX_LINES);
  return shown.map((line, i) => (
    <span aria-hidden className={styles.line} data-line={line} key={i} />
  ));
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
  readonly row: Pick<TreeRow, "id" | "text" | "label">;
  readonly conversation: ConversationKey;
  readonly reader: Reader;
  readonly mover: Mover | undefined;
  /** A move to it is under way, whoever asked for it. */
  readonly moving: boolean;
  /** The chat stands there: nothing to ask. */
  readonly already: boolean;
  readonly skipPrompt: boolean;
  readonly onBack: () => void;
  readonly onDone: (words: string, text?: string) => void;
  /** It shows a move another page asked for, and keeps its end on screen. */
  readonly onJoin: () => void;
}

type Step = "ask" | "instructions" | "name";

/** What to do with the row picked: pi's question, its copy and its name. */
function Foot(props: FootProps) {
  const { row, conversation, reader, mover, already, skipPrompt } = props;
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
        return props.onDone(t("moved"), answer.text);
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
          {already ? (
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
