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
import { useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useMemo, useState } from "react";
import { giveBack } from "./composer.ts";
import { TreePaneToken } from "./contract.web.ts";
import type { MoveAnswer } from "./durable/chat.ts";
import { type FootChoice, footMenu } from "./foot.ts";
import { messages } from "./messages.ts";
import { useStanding } from "./place.ts";
import { TreeRemote } from "./remote.ts";
import styles from "./turn-action.module.css";

/** The choices the button presses on, by the names `foot.ts` gives them (the order is its own). */
const SUMMARY = "summary";
const MINE = "mine";
const TREE = "tree";
type Choice = FootChoice;

/** What a turn's end needs to offer the move back to it (the transcript's own `TurnActionPlace`). */
export interface TurnEndPlace {
  readonly session: SessionId;
  readonly conversation: ConversationKey;
  /** The entry the turn ended in (the tree's own id). */
  readonly entry: string;
}

/**
 * The branch button and its choices: no summary, a summary, a summary with the
 * person's own instructions, and the tree's own view. Drawn only for someone
 * the tree lets move the chat (`can.stop`), so a viewer of a shared chat sees
 * the turn as before.
 *
 * On the foot the chat stands at there is nothing below to go back from, and
 * that foot keeps the button all the same, offering the one press that still
 * means something there: the tree's own view, the tab the session area's "+"
 * menu opens (Pier, 2027-01-02 05:14Z). Which foot that is, and what it
 * offers, is the rule in `foot.ts`.
 */
export function TurnAction({ session, conversation, entry }: TurnEndPlace) {
  const { t } = useMessages(messages);
  // Two holds: the rights (does this person move the chat, and may they read its place), and the
  // worker's own counter, which is a read of its own. Asked together, a grant without `changes` would
  // make the whole hold unavailable and take the button away from someone allowed to use it (a
  // reader's finding: the button must be drawn as before, never missing).
  const hold = useHeld(TreeRemote, { session }, []);
  const ticks = useHeld(TreeRemote, { session }, ["changes"]);
  // The session area around the chat, which opens a view in it: none where a chat shows without one (a hosted view, a
  // chat on its own), where the tree has no tab to open and the foot the chat stands at draws no button.
  const side = useSessionSide();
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
  // Every foot that has history below it keeps the three moves back and gains the tree's own view after them; nothing
  // newer stands below this foot (the tree's own `here`), so it offers that one alone. A foot with no area to open the
  // tree in offers no tree, and the last one then draws no button at all, as before this rule (place.ts says which foot
  // that is; a read that keeps failing draws every button as before, because a missing control is the worse fault, and
  // so does someone who may move the chat but not read it).
  const choices = footMenu({
    last: standing.hidden,
    mayOpenTree: side !== undefined,
  });
  if (choices.length === 0) return null;
  const labels: Record<FootChoice, string> = {
    here: t("goBackHere"),
    summary: t("goBackSummary"),
    mine: t("goBackMine"),
    tree: t("openTree"),
  };
  const items: { value: Choice; label: string }[] = choices.map((value) => ({
    value,
    label: labels[value],
  }));
  return (
    <span className={styles.turn}>
      <Dropdown.Root<Choice>
        items={items}
        onOpenChange={popup.onOpenChange}
        onValueChange={(next) => {
          if (next === null) return;
          if (next === TREE) {
            // The tree's own view, in the area around the chat: the tab, and the pane's words, that its "+" menu opens.
            side?.open(TreePaneToken);
            return;
          }
          if (next === MINE) {
            // What was typed before is still there: a refused move must not cost the person their words.
            setAsking(true);
          } else void go(next === SUMMARY);
        }}
        open={popup.open}
      >
        <Dropdown.Trigger
          aria-label={choices[0] === TREE ? t("openTree") : t("goBackHere")}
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
