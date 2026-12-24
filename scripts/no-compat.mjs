// In the archive's bundle instead of @earendil-works/pi-ai/compat, which brings
// every provider's SDK: only pi's own compaction calls a model through it, and
// the archive never compacts.
export function completeSimple() {
  throw new Error("pi-tree-navigator's archive calls no model");
}
