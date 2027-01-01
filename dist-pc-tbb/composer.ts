/**
 * The chat's input field, for the tree pane: a message picked in the tree goes
 * back into it, as in pi's terminal. Pi Roam gives the field only to parts of
 * the composer, so a part that draws nothing hands it over here.
 */
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect } from "react";

type Field = Pick<ComposerButtonProps, "insert" | "focus">;

const fields = new Map<string, Field>();
/** A text for a field the page doesn't show yet, as on a phone. */
const waiting = new Map<string, string>();
/** A text that could not go back in because the field held unsent words. */
const takers = new Map<symbol, (key: string, text: string) => void>();

const keyOf = (session: SessionId, conversation: ConversationKey) =>
  `${session}/${conversation}`;

/** Draws nothing: the row under the composer stays hidden. */
export function FieldPart({ where, insert, focus }: ComposerButtonProps) {
  const { session, conversation } = where;
  const key =
    session === undefined || conversation === undefined
      ? undefined
      : keyOf(session, conversation);
  useEffect(() => {
    if (key === undefined) return;
    const field = { insert, focus };
    fields.set(key, field);
    const text = waiting.get(key);
    if (text !== undefined) {
      waiting.delete(key);
      // Someone's unsent words win: the page that kept this text is told.
      if (!put(field, text))
        for (const tell of takers.values()) tell(key, text);
    }
    return () => {
      if (fields.get(key) === field) fields.delete(key);
    };
  }, [key, insert, focus]);
  return null;
}

/** The element a person types a message in, around `target`; none elsewhere. */
export function fieldAround(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element
    ? target.closest<HTMLElement>("[data-composer-field]")
    : null;
}

/** Whether nothing is written in a composer's field. */
export function isEmpty(field: HTMLElement): boolean {
  const area = field.querySelector("textarea");
  if (area) return area.value.trim() === "";
  const box = field.querySelector("[contenteditable]");
  // A chip (a mention, a picture) counts as written.
  return (
    !box ||
    (box.textContent?.trim() === "" &&
      box.querySelector("[contenteditable=false], img") === null)
  );
}

function put(field: Field, text: string): boolean {
  const shown = document.querySelectorAll<HTMLElement>("[data-composer-field]");
  let element: HTMLElement | null | undefined = shown[0];
  if (shown.length !== 1) {
    // Several chats side by side: the one that takes the focus is ours.
    field.focus();
    element = fieldAround(document.activeElement);
  }
  // Someone's unsent words are never taken away: the caller says so instead.
  if (!element || !isEmpty(element)) return false;
  field.insert(text);
  return true;
}

/**
 * Put `text` in the chat's field, unless something is written there. Answers
 * whether the words are in the box now: false means the field has other text, or
 * the page doesn't show it yet.
 */
export function giveBack(
  session: SessionId,
  conversation: ConversationKey,
  text: string,
): boolean {
  const key = keyOf(session, conversation);
  const field = fields.get(key);
  if (field) return put(field, text);
  waiting.set(key, text);
  return true;
}

export function focusField(
  session: SessionId,
  conversation: ConversationKey,
): void {
  fields.get(keyOf(session, conversation))?.focus();
}

/**
 * Told when a text the pane handed over could not go back into the box, with the
 * chat's key and the text: the pane then says so and offers Copy.
 */
export function onTaken(tell: (key: string, text: string) => void): () => void {
  const id = Symbol("taken");
  takers.set(id, tell);
  return () => {
    takers.delete(id);
  };
}

/** The key the pane and this field agree on. */
export function fieldKey(
  session: SessionId,
  conversation: ConversationKey,
): string {
  return keyOf(session, conversation);
}
