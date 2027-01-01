/**
 * Opens the tree pane: from the command menu, and with a double Escape as pi's
 * terminal does (doubleEscapeAction). Pi Roam's own keys can't be a double
 * Escape, so this listens itself.
 */
import {
  type Command,
  HistoryIcon,
  useCommand,
  useHeld,
} from "@earendil-works/pi-roam/v1/web";
import type { SideCommandsProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useRef } from "react";
import { fieldAround, isEmpty } from "./composer.ts";
import { askForFork, askForTree } from "./fork-ask.ts";
import { messages } from "./messages.ts";
import { navigateTreePlugin } from "./plugin.ts";
import { TreeRemote } from "./remote.ts";

export const OpenTree: Command = {
  id: navigateTreePlugin.id("open"),
  title: messages.message("title"),
  icon: HistoryIcon,
};

/** pi's `/fork`: the list of the conversation's own messages, to go back before one. */
export const ForkFrom: Command = {
  id: navigateTreePlugin.id("fork"),
  title: messages.message("forkTitle"),
  icon: HistoryIcon,
};

/** pi's own time between the two presses. */
const DOUBLE_MS = 500;
/** What Escape closes first. */
const OVERLAYS =
  "[role=dialog], [role=alertdialog], [role=menu], [role=listbox]";
const FIELDS = "input, textarea, select, [contenteditable]";

/** Whether this Escape has nothing else to do: no field but an empty composer. */
function isFree(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat) return false;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
    return false;
  }
  const field = fieldAround(event.target);
  if (field) return isEmpty(field);
  return !(event.target instanceof Element && event.target.closest(FIELDS));
}

export function TreeCommands({ session, open }: SideCommandsProps<undefined>) {
  useCommand(OpenTree, () => {
    askForTree(session);
    open();
  });
  useCommand(ForkFrom, () => {
    askForFork(session);
    open();
  });
  const hold = useHeld(TreeRemote, { session }, ["doubleEscape"]);
  // Until the setting is read, the key does nothing: pi's "none" must never be
  // read as "tree" for the second before it loads.
  const action =
    hold.kind === "ready" ? hold.held.data.doubleEscape : undefined;
  // pi's "fork" is the same key, opening the list to go back before one.
  const on = action !== undefined && action !== "none";
  const opener = useRef(open);
  opener.current = open;
  useEffect(() => {
    if (!on) return;
    let last = 0;
    let covered = false;
    // Before the page: by the time the key gets here, the overlay is gone.
    const before = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        covered = document.querySelector(OVERLAYS) !== null;
      }
    };
    const after = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || covered || !isFree(event)) {
        last = 0;
        return;
      }
      const now = Date.now();
      if (now - last < DOUBLE_MS) {
        last = 0;
        event.preventDefault();
        if (action === "fork") askForFork(session);
        else askForTree(session);
        opener.current();
      } else last = now;
    };
    window.addEventListener("keydown", before, true);
    window.addEventListener("keydown", after);
    return () => {
      window.removeEventListener("keydown", before, true);
      window.removeEventListener("keydown", after);
    };
  }, [on, action, session]);
  return null;
}
