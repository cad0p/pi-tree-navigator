/**
 * Where the chat stands, shared by every turn foot of that chat: one
 * `TreeRemote.place` read answers for all of them, because the newest turn
 * must lose the button without every foot asking the worker the same question.
 * A foot reads the store synchronously, so one that mounts later decides with
 * the answer already known in its first render.
 *
 * Only the newest foot can stand at the place: after a move the entry the chat
 * goes back to is the last one it draws, so every older foot's press would do
 * something. That is why an unanswered foot is hidden only while it is the
 * newest of the mounted ones: the older buttons are there from the first render
 * and nothing jumps in when the read answers (main, 2027-01-02 03:50Z: older
 * feet show at once, and the last message never flashes one).
 */
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from "react";

/**
 * What the feet know about the place: `pending` until the first read answers,
 * `known` with the entry the chat stands at (a Durable entry id, as the
 * transcript names entries), or `failed` after two reads in a row gave no
 * answer, when the button is drawn as it always was.
 */
export type Standing =
  | { readonly kind: "pending" }
  | { readonly kind: "known"; readonly here: string }
  | { readonly kind: "failed" };

/** What `useAction`'s `overlap` answers, in the part this read needs. */
export type PlaceRead = () => Promise<
  | { readonly kind: "done"; readonly value: unknown }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "busy" }
>;

const PENDING: Standing = { kind: "pending" };
const FAILED: Standing = { kind: "failed" };

/** The wait before the one retry a failed read gets. */
const RETRY_MS = 2_000;

/** What every foot of a chat reads: the place, the newest foot, and which entries an answer judged. */
interface Snapshot {
  readonly standing: Standing;
  /** The newest entry among the mounted feet: the only foot that can be the place. */
  readonly newest: string | undefined;
  /** Counts the answers: a foot whose entry was mounted when one came was judged by it. */
  readonly judgedAt: number;
}

interface Store {
  standing: Standing;
  /** The entries of the mounted feet, and how many feet each one has. */
  readonly feet: Map<string, number>;
  /** The entries that were mounted when a read answered: the place, or elsewhere. */
  judged: Set<string>;
  judgedAt: number;
  readonly listeners: Set<() => void>;
  /** The reads of the mounted feet; any one of them may ask. */
  readonly readers: Set<PlaceRead>;
  /** The `changes` value the feet now want read. */
  wanted: number | undefined;
  /** The last `changes` value a read answered for. */
  readAt: number | undefined;
  reading: boolean;
  /** Reads that failed since the last one answered a place. */
  misses: number;
  retry: ReturnType<typeof setTimeout> | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  readonly snapshot: () => Snapshot;
}

/** One store per session and conversation, for the page's life. */
const stores = new Map<string, Store>();

function storeOf(key: string): Store {
  const known = stores.get(key);
  if (known !== undefined) return known;
  const listeners = new Set<() => void>();
  const store: Store = {
    standing: PENDING,
    feet: new Map(),
    judged: new Set(),
    judgedAt: 0,
    listeners,
    readers: new Set(),
    wanted: undefined,
    readAt: undefined,
    reading: false,
    misses: 0,
    retry: undefined,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop(store);
      };
    },
    snapshot: () => describe(store),
  };
  stores.set(key, store);
  return store;
}

/**
 * The store as the feet read it. Held in one object per change so that
 * `useSyncExternalStore` gets the same value twice in a row (it would loop
 * otherwise) and every foot re-renders exactly when one of the three changes.
 */
const snapshots = new WeakMap<Store, Snapshot>();

function describe(store: Store): Snapshot {
  const newest = newestOf(store.feet);
  const known = snapshots.get(store);
  if (
    known !== undefined &&
    known.standing === store.standing &&
    known.newest === newest &&
    known.judgedAt === store.judgedAt
  )
    return known;
  const next: Snapshot = {
    standing: store.standing,
    newest,
    judgedAt: store.judgedAt,
  };
  snapshots.set(store, next);
  return next;
}

/** The newest entry among the mounted feet. Entry ids are numbers; anything else compares as text. */
function newestOf(feet: Map<string, number>): string | undefined {
  let newest: string | undefined;
  for (const entry of feet.keys()) {
    if (newest === undefined || newer(entry, newest)) newest = entry;
  }
  return newest;
}

function newer(a: string, b: string): boolean {
  const left = Number(a);
  const right = Number(b);
  if (Number.isFinite(left) && Number.isFinite(right)) return left > right;
  return a > b;
}

/** No foot is mounted any more: no retry stays armed and no read starts. */
function stop(store: Store): void {
  if (store.retry !== undefined) clearTimeout(store.retry);
  store.retry = undefined;
}

function samePlace(a: Standing, b: Standing): boolean {
  if (a.kind === "known") return b.kind === "known" && a.here === b.here;
  return b.kind === a.kind;
}

function notify(store: Store): void {
  for (const listener of store.listeners) listener();
}

function setStanding(store: Store, next: Standing): void {
  if (samePlace(store.standing, next)) return;
  store.standing = next;
  notify(store);
}

/** A foot is mounted with this entry (its first render must already know whether it may draw). */
function enter(store: Store, entry: string): void {
  const feet = store.feet.get(entry) ?? 0;
  store.feet.set(entry, feet + 1);
  // Only the newest foot's answer changes with this, but every foot re-renders once: it is the one
  // render that turns the button of the foot before it on.
  if (feet === 0) notify(store);
}

/** A foot is gone: the one before it becomes the newest, and the one that may stand at the place. */
function leave(store: Store, entry: string): void {
  const feet = store.feet.get(entry);
  if (feet === undefined) return;
  if (feet > 1) store.feet.set(entry, feet - 1);
  else store.feet.delete(entry);
  notify(store);
}

/** A foot wants the place for `changes`; the first ask starts the one read. */
function want(store: Store, changes: number): void {
  store.wanted = changes;
  // A tick no answer covers yet: the newest foot waits for this read, exactly as it does on first load,
  // or a foot the chat has just moved to would draw its button for one round trip and then hide it
  // (a reader's finding). The place the feet still know is the last answer's, and it keeps the foot
  // standing there hidden meanwhile.
  if (store.judged.size > 0 && changes !== store.readAt) {
    store.judged = new Set();
    store.judgedAt += 1;
    notify(store);
  }
  kick(store);
}

/** Starts the one read the feet are owed, if any is (one at a time, one per changes value). */
function kick(store: Store): void {
  if (store.reading || store.listeners.size === 0) return;
  const wanted = store.wanted;
  if (wanted === undefined || wanted === store.readAt) return;
  const [read] = store.readers;
  if (read === undefined) return;
  // A retry that was waiting is this read now.
  if (store.retry !== undefined) clearTimeout(store.retry);
  store.retry = undefined;
  store.reading = true;
  void read().then(
    (answer) => {
      store.reading = false;
      const here =
        answer.kind === "done"
          ? (answer.value as { here?: unknown } | null | undefined)?.here
          : undefined;
      if (typeof here !== "string") {
        miss(store);
        return;
      }
      store.readAt = wanted;
      store.misses = 0;
      // Every foot mounted now is judged by this answer: the place itself, or elsewhere.
      store.judged = new Set(store.feet.keys());
      store.judgedAt += 1;
      setStanding(store, { kind: "known", here });
      notify(store);
      // The chat may have moved while this read was out: the newest tick is still owed.
      kick(store);
    },
    () => {
      store.reading = false;
      miss(store);
    },
  );
}

/**
 * A read that did not answer a place (it failed, was refused, or the tree had
 * none): the first one gets one retry, and the second in a row draws the button
 * as it always was, because a missing control is the worse fault. No third ask
 * follows on its own: a worker that refuses is not polled forever, and a new
 * `changes` value reads again.
 */
function miss(store: Store): void {
  store.misses += 1;
  if (store.misses >= 2) setStanding(store, FAILED);
  if (store.misses === 1 && store.retry === undefined) {
    store.retry = setTimeout(() => {
      store.retry = undefined;
      kick(store);
    }, RETRY_MS);
  }
}

/** What one foot must do with its button. */
export interface TurnRule {
  /** True when this foot draws no button: it stands at the place, or it is the newest and unjudged. */
  readonly hidden: boolean;
}

/**
 * The place the chat stands at, shared by every foot of that chat: one read per
 * chat and `changes` value, not one per foot. `read` is the foot's own action
 * over `TreeRemote.place`, so the store needs no hook of its own; it is
 * undefined before the hold is ready and for someone who may move the chat but
 * not read it, and the foot then draws the button as it always did.
 */
export function useStanding(
  session: SessionId,
  conversation: ConversationKey,
  entry: string,
  changes: number | undefined,
  read: PlaceRead | undefined,
): TurnRule {
  const key = `${session}/${conversation}`;
  const store = useMemo(() => storeOf(key), [key]);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.snapshot,
    store.snapshot,
  );
  useEffect(() => {
    if (read === undefined || changes === undefined) return;
    store.readers.add(read);
    want(store, changes);
    return () => {
      store.readers.delete(read);
    };
  }, [store, read, changes]);
  // The newest foot is the only one that can stand at the place, so this foot is one of the two the
  // store must count before it can answer anything. A LAYOUT effect, not an effect: the first render
  // of the last foot does not know yet that it is the last one, and the browser must not paint that
  // frame — a button that appears and goes again on the last message is the fault this file exists for.
  useLayoutEffect(() => {
    enter(store, entry);
    return () => {
      leave(store, entry);
    };
  }, [store, entry]);
  // Nobody to ask (no read, or no hold yet): the button is drawn as it always was, in every foot.
  if (read === undefined || changes === undefined) return { hidden: false };
  // Two reads in a row that gave nothing: drawing the button as it always was is the safer fault.
  if (snapshot.standing.kind === "failed") return { hidden: false };
  // This foot is the place the chat stands at: it has nothing newer below it to go back from.
  if (snapshot.standing.kind === "known" && snapshot.standing.here === entry) {
    return { hidden: true };
  }
  // The newest foot before an answer judged it: it may be the place, so it starts hidden and the
  // older feet (which can only go back) are drawn at once, with nothing jumping in later.
  const unjudged = !store.judged.has(entry);
  return { hidden: unjudged && snapshot.newest === entry };
}
