/**
 * Folding, as pi's tree does it (tree-selector.js): the first row of a branch
 * folds, and so does a root; everything under it goes out of sight. The other
 * rows keep their places, so the page does it alone, at once.
 */
import type { TreeRow } from "./durable/tree.ts";

export interface Shown {
  readonly row: TreeRow;
  /** A press folds or unfolds it: pi's ⊟ and ⊞. */
  readonly fold?: "open" | "folded";
  /** How many rows a folded one hides. */
  readonly hides: number;
}

export interface Folded {
  readonly shown: readonly Shown[];
  /** Where a row is in `shown`; for one out of sight, the folded row over it. */
  indexOf(id: string): number;
  /** The row pi's fold key jumps to when there is nothing to fold. */
  segmentStart(at: number): number;
  /** The same for the unfold key: the next branch point, or the end. */
  segmentEnd(at: number): number;
}

export function foldRows(
  rows: readonly TreeRow[],
  folded: ReadonlySet<string>,
): Folded {
  const children = new Map<string | null, number>();
  for (const { above } of rows) {
    children.set(above, (children.get(above) ?? 0) + 1);
  }
  const shown: { row: TreeRow; fold?: "open" | "folded"; hides: number }[] = [];
  /** The place of every row; one out of sight has the place of its fold. */
  const places = new Map<string, number>();
  const firstUnder = new Map<string, number>();
  // A row comes after the one above it, so one pass sees the folds first.
  for (const row of rows) {
    const over = row.above === null ? undefined : places.get(row.above);
    const above = over === undefined ? undefined : shown[over];
    if (over !== undefined && above?.fold === "folded") {
      above.hides++;
      places.set(row.id, over);
      continue;
    }
    if (row.above !== null && !firstUnder.has(row.above)) {
      firstUnder.set(row.above, shown.length);
    }
    const foldable =
      children.has(row.id) &&
      (row.above === null || (children.get(row.above) ?? 0) > 1);
    places.set(row.id, shown.length);
    shown.push({
      row,
      ...(foldable ? { fold: folded.has(row.id) ? "folded" : "open" } : {}),
      hides: 0,
    });
  }
  return {
    shown,
    indexOf: (id) => places.get(id) ?? -1,
    segmentStart(at) {
      let now = at;
      for (;;) {
        const above = shown[now]?.row.above;
        if (above === undefined || above === null) return now;
        if (now < at && (children.get(above) ?? 0) > 1) return now;
        now = places.get(above) ?? now;
      }
    },
    segmentEnd(at) {
      let now = at;
      for (;;) {
        const id = shown[now]?.row.id;
        const next = id === undefined ? undefined : firstUnder.get(id);
        if (id === undefined || next === undefined) return now;
        now = next;
        if ((children.get(id) ?? 0) > 1) return now;
      }
    },
  };
}
