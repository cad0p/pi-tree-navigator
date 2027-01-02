import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { cacheTouch, touchPath } from "./warming.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "warming-"));
  dirs.push(dir);
  return dir;
}

/** pc-cache-warming's record, written as it writes it (again.ts, `touched`). */
function record(dir: string, id: number, body: unknown): void {
  mkdirSync(join(dir, "cache", "pc-cache-warming"), { recursive: true });
  writeFileSync(touchPath(dir, id), JSON.stringify(body));
}

/** One believable record, for the field a test spoils. */
const good = {
  v: 1,
  at: 1_700_000_000_000,
  ttlMs: 300_000,
  provider: "anthropic-1",
  model: "claude-opus-5-6",
};
const NOW = 1_700_000_060_000;

describe("the warming plugin's record", () => {
  it("reads the last warm touch of one conversation", () => {
    const dir = folder();
    record(dir, 7, good);
    assert.deepEqual(cacheTouch(dir, 7, NOW), {
      at: good.at,
      ttlMs: good.ttlMs,
      provider: good.provider,
      model: good.model,
    });
  });

  it("says nothing of a chat the warming never wrote", () => {
    assert.equal(cacheTouch(folder(), 8, NOW), undefined);
    assert.equal(cacheTouch(undefined, 8, NOW), undefined);
  });

  it("never reads a broken record as a touch", () => {
    const dir = folder();
    for (const body of [
      { ...good, v: 2 },
      { ...good, at: "soon" },
      { ...good, at: 0 },
      { ...good, ttlMs: undefined },
      { ...good, ttlMs: 0 },
      { ...good, ttlMs: -1 },
      { ...good, provider: "" },
      { ...good, model: 7 },
    ]) {
      record(dir, 9, body);
      assert.equal(cacheTouch(dir, 9, NOW), undefined, JSON.stringify(body));
    }
    writeFileSync(touchPath(dir, 9), "{");
    assert.equal(cacheTouch(dir, 9, NOW), undefined);
  });

  // (5) A moment in the future is not one this machine wrote, and no prompt
  // cache entry outlives an hour: both are no touch, so today's rule counts.
  it("believes no moment in the future and no entry longer than an hour", () => {
    const dir = folder();
    record(dir, 10, { ...good, at: NOW + 2 * 60_000 });
    assert.equal(cacheTouch(dir, 10, NOW), undefined);
    // A minute ahead is a clock that is a little off, not a lie.
    record(dir, 10, { ...good, at: NOW + 30_000 });
    assert.notEqual(cacheTouch(dir, 10, NOW), undefined);
    record(dir, 11, { ...good, ttlMs: 60 * 60_000 + 1 });
    assert.equal(cacheTouch(dir, 11, NOW), undefined);
    record(dir, 11, { ...good, ttlMs: 60 * 60_000 });
    assert.notEqual(cacheTouch(dir, 11, NOW), undefined);
  });

  // (5) Somebody else's file: its size is looked at before it is read.
  it("never reads a file too large to be a record", () => {
    const dir = folder();
    mkdirSync(join(dir, "cache", "pc-cache-warming"), { recursive: true });
    // A record still, and over the size a record can be.
    writeFileSync(
      touchPath(dir, 12),
      JSON.stringify({ ...good, pad: "x".repeat(4_200) }),
    );
    assert.equal(cacheTouch(dir, 12, NOW), undefined);
    record(dir, 12, good);
    assert.notEqual(cacheTouch(dir, 12, NOW), undefined);
  });
});
