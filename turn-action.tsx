/**
 * "Go back here" beside the end of a turn in the chat: the same move the tree
 * view in the pane makes, one press away from the line a person is reading
 * (Pier, 2027-01-01: a chat has no way back to its own history without opening
 * the tree first). The server call, its words and who may make it are the
 * tree's own: `TreeRemote.goTo`, and the tick `stop` the tree view already
 * asks for, refused by the worker for anyone else.
 */
import {
  Button,
  Dropdown,
  Modal,
  Text,
  TextArea,
} from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
  CallSplitIcon,
  ErrorLine,
  useAction,
  useHeld,
  useMessages,
  usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { useMemo, useState } from "react";
import { giveBack } from "./composer.ts";
import type { MoveAnswer } from "./durable/chat.ts";
import { messages } from "./messages.ts";
import { useStanding } from "./place.ts";
import { TreeRemote } from "./remote.ts";
import styles from "./turn-action.module.css";

/** The three choices, in the order pier named them. */
const HERE = "here";
const SUMMARY = "summary";
const MINE = "mine";
type Choice = typeof HERE | typeof SUMMARY | typeof MINE;

/** What a turn's end needs to offer the move back to it (the transcript's own `TurnActionPlace`). */
export interface TurnEndPlace {
  readonly session: SessionId;
  readonly conversation: ConversationKey;
  /** The entry the turn ended in (the tree's own id). */
  readonly entry: string;
}

/**
 * The branch button and its choices: no summary, a summary, or a summary with
 * the person's own instructions. Drawn only for someone the tree lets move the
 * chat (`can.stop`), so a viewer of a shared chat sees the turn as before.
 */
export function TurnAction({ session, conversation, entry }: TurnEndPlace) {
  const { t } = useMessages(messages);
  // Two holds: the rights (does this person move the chat, and may they read its place), and the
  // worker's own counter, which is a read of its own. Asked together, a grant without `changes` would
  // make the whole hold unavailable and take the button away from someone allowed to use it (a
  // reader's finding: the button must be drawn as before, never missing).
  const hold = useHeld(TreeRemote, { session }, []);
  const ticks = useHeld(TreeRemote, { session }, ["changes"]);
  const popup = usePopup();
  const [asking, setAsking] = useState(false);
  const [words, setWords] = useState("");
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const held = hold.kind === "ready" ? hold.held : undefined;
  // Who may take the chat back is the tree's own tick, refused on the server for anybody else.
  const mover = held?.can.stop;
  const reader = mover === undefined ? undefined : held?.can.read;
  const moving = useAction(mover);
  const reading = useAction(reader);
  const { overlap } = reading;
  const read = useMemo(
    () =>
      reader === undefined
        ? undefined
        : () => overlap((ctx) => reader.place({ conversation }, ctx)),
    [reader, overlap, conversation],
  );
  const changes = ticks.kind === "ready" ? ticks.held.data.changes : undefined;
  const standing = useStanding(
    session,
    conversation,
    String(entry),
    changes,
    read,
  );

  const go = async (summarize: boolean, instructions?: string) => {
    // One move at a time: a second press while the first still runs would clear its own line and start beside it.
    if (mover === undefined || busy) return;
    setAsking(false);
    setNote(undefined);
    setBusy(true);
    const result = await moving.run((ctx) =>
      mover.goTo(
        {
          conversation,
          // The transcript hands a durable entry id, a number; the tree's own call names it as text.
          id: String(entry),
          summarize,
          ...(instructions === undefined ? {} : { instructions }),
        },
        ctx,
      ),
    );
    setBusy(false);
    if (result.kind === "busy") return;
    if (result.kind !== "done") {
      setNote(result.kind === "failed" ? t("failedUnknown") : t("working"));
      // The person's own instructions stay in the box: the sheet comes back with them, as the pane leaves them.
      if (instructions !== undefined) setAsking(true);
      return;
    }
    // Cast: `goTo` answers a MoveAnswer, `unknown` on the wire.
    const answer = result.value as MoveAnswer | null;
    if (answer === null) return;
    switch (answer.kind) {
      case "moved":
        // The person's own words go back into the box, as the tree pane does.
        if (
          answer.text !== undefined &&
          !giveBack(session, conversation, answer.text)
        )
          setNote(t("boxTaken"));
        return;
      case "already":
        // Nothing moved because there was nothing to move: say so, rather than leave the press without an answer.
        setNote(t("already"));
        return;
      case "cancelled":
        setNote(t("cancelled"));
        return;
      case "failed":
        setNote(t("failed", answer.error));
        if (instructions !== undefined) setAsking(true);
        return;
      case "refused":
        setNote(t(answer.why === "moving" ? "underWay" : answer.why));
        if (instructions !== undefined) setAsking(true);
    }
  };

  if (mover === undefined) return null;
  // No button on the foot the chat already stands at (the tree's own `here`): there is nothing newer
  // below it to go back from (Pier, 2027-01-02 03:35Z). Only the newest foot can be that one, so the
  // older feet are drawn at once and the newest is hidden until the shared read has judged it
  // (place.ts); a read that keeps failing draws every button as before, because a missing control is
  // the worse fault, and so does someone who may move the chat but not read it.
  if (standing.hidden) return null;
  const items: { value: Choice; label: string }[] = [
    { value: HERE, label: t("goBackHere") },
    { value: SUMMARY, label: t("goBackSummary") },
    { value: MINE, label: t("goBackMine") },
  ];
  return (
    <span className={styles.turn}>
      <Dropdown.Root<Choice>
        items={items}
        onOpenChange={popup.onOpenChange}
        onValueChange={(next) => {
          if (next === null) return;
          if (next === MINE) {
            // What was typed before is still there: a refused move must not cost the person their words.
            setAsking(true);
          } else void go(next === SUMMARY);
        }}
        open={popup.open}
      >
        <Dropdown.Trigger
          aria-label={t("goBackHere")}
          className={styles.button}
        >
          <CallSplitIcon />
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Positioner>
            <Dropdown.Popup>
              <Dropdown.List>
                {items.map((item) => (
                  <Dropdown.Item key={item.value} value={item.value}>
                    <Dropdown.ItemText>{item.label}</Dropdown.ItemText>
                  </Dropdown.Item>
                ))}
              </Dropdown.List>
            </Dropdown.Popup>
          </Dropdown.Positioner>
        </Dropdown.Portal>
      </Dropdown.Root>
      {busy ? (
        <Text className={styles.note} role="status">
          {t("moving")}
        </Text>
      ) : (
        <Text className={styles.note} role="status">
          {note}
        </Text>
      )}
      {moving.error === undefined ? null : <ErrorLine text={moving.error} />}
      {asking ? (
        <Modal.Root
          onOpenChange={(open) => (open ? undefined : setAsking(false))}
          open
        >
          <Modal.Portal>
            <Modal.Backdrop variant="blur" />
            <Modal.Viewport>
              <Modal.Popup className={styles.modal}>
                <Modal.Title>{t("goBackMine")}</Modal.Title>
                <TextArea
                  aria-label={t("instructions")}
                  autoFocus
                  onValueChange={(value) => setWords(value)}
                  placeholder={t("instructions")}
                  rows={4}
                  value={words}
                />
                <div className={styles.choices}>
                  <Button
                    disabled={busy || words.trim() === ""}
                    hierarchy="primary"
                    onClick={() => void go(true, words.trim())}
                  >
                    {t("goBack")}
                  </Button>
                  <Button hierarchy="tertiary" onClick={() => setAsking(false)}>
                    {t("cancel")}
                  </Button>
                </div>
              </Modal.Popup>
            </Modal.Viewport>
          </Modal.Portal>
        </Modal.Root>
      ) : null}
    </span>
  );
}
