/**
 * The rule behind the button beside the end of a turn (`foot.ts`): which
 * choices stand on which foot, in their order, and where nothing is drawn.
 *
 * Node test runner. Run with: pnpm test
 */

import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { footMenu } from "./foot.ts";

const THREE = ["here", "summary", "mine"];

describe("footMenu", () => {
  it("offers only the tree's view on the foot the chat stands at", () => {
    assert.deepEqual(footMenu({ last: true, mayOpenTree: true }), ["tree"]);
  });
  it("puts the tree's view after the three moves back on every other foot", () => {
    assert.deepEqual(footMenu({ last: false, mayOpenTree: true }), [
      ...THREE,
      "tree",
    ]);
  });
  it("keeps the three alone where there is no area to open the tree in", () => {
    assert.deepEqual(footMenu({ last: false, mayOpenTree: false }), THREE);
  });
  it("draws no button where the last foot cannot open the tree", () => {
    assert.deepEqual(footMenu({ last: true, mayOpenTree: false }), []);
  });
});
