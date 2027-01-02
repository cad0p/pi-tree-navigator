/**
 * What the button beside the end of a turn offers, by the foot it stands on.
 *
 * The button's first three choices all move the chat back, so on the foot the
 * chat already stands at there is nothing to move from: that foot keeps the
 * button and offers the one press that still means something there, which is
 * the tree's own view — the fourth choice every other foot has (Pier,
 * 2027-01-02 05:14Z: "the tree navigation button should stay visible also for
 * the last message, but only show what would be the 4th option in the others:
 * to open the session tree view tab").
 *
 * Both facts the rule needs come from the page: `place.ts` says that no newer
 * foot stands below this one, `useSessionSide()` says whether there is an area
 * to open the tree's view in. It is a function of its own so that the rule can
 * be read and tried without a browser.
 */

/** What one of the button's choices is, by the names `turn-action.tsx` presses. */
export type FootChoice = "here" | "summary" | "mine" | "tree";

/** What the foot knows about itself. */
export interface FootFacts {
  /**
   * Nothing newer stands below this foot: the chat stands at it (the tree's
   * own `here`), or it is the newest foot of the chat and the read that
   * judges it has not answered yet. Only the newest foot can be the place.
   */
  readonly last: boolean;
  /**
   * There is an area around the chat to open the tree's view in
   * (`useSessionSide()`). A chat shown without one (a hosted view, a chat on
   * its own) can open no view, so its last foot offers nothing.
   */
  readonly mayOpenTree: boolean;
}

/**
 * The choices the button shows, in the order it shows them; an empty list is
 * no button at all.
 *
 * Every foot that has history below it keeps the three moves back and gains
 * the tree's own view after them, as its fourth. The last foot offers that one
 * choice alone. Without an area to open the view in, a foot offers no tree (the
 * press would do nothing) and the last foot no button at all.
 *
 * The three are granted exactly as they were: a foot that is not the place has
 * history below it, or the read that would say so failed and the button is
 * drawn as it always was. Whoever the tree does not let move the chat is not
 * asked here at all (`turn-action.tsx` draws nothing for them); this decides
 * only what the feet that are drawn offer.
 */
export function footMenu(foot: FootFacts): readonly FootChoice[] {
  if (foot.last) return foot.mayOpenTree ? ["tree"] : [];
  const back: FootChoice[] = ["here", "summary", "mine"];
  return foot.mayOpenTree ? [...back, "tree"] : back;
}
