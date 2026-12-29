/** The pi session beside a chat, without a harness. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  SessionManager,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { KINDS, Mirror, type NativeEntry } from "./mirror.ts";

const open = () =>
  new Mirror(
    {
      createSession: (cwd) => SessionManager.inMemory(cwd),
      convertToLlm: (messages) => convertToLlm(messages) as never,
      sessionEntryToContextMessages,
    },
    "/tmp",
    "c1",
  );

describe("a message the core puts in again", () => {
  it("keeps who sent it, also after a restart", async () => {
    const data = { author: { kind: "person", person: "p", name: "Ada" } };
    const sent: NativeEntry = {
      id: 1,
      kind: "pi.harness.input",
      model: [{ role: "user", content: "late", timestamp: 1 }],
      data,
    };
    const mirror = open();
    mirror.replay([sent]);
    const entry = mirror.sm.getEntry("d1");
    assert.ok(entry?.type === "message");
    const again = mirror.sm.appendMessage(entry.message as UserMessage);
    const input = { kind: "pi.harness.input", data };
    assert.deepEqual(mirror.input(again), input);

    const stored: NativeEntry[] = [];
    await mirror.save(async (change) => {
      await change(async (draft) => {
        stored.push({ ...draft, id: 2, head: undefined });
        return 2;
      });
    });
    assert.deepEqual(
      stored.map(({ kind }) => kind),
      [KINDS.again],
    );
    const later = open();
    later.replay([sent, ...stored]);
    assert.deepEqual(later.input(again), input);
  });

  it("knows nobody for a message of its own", () => {
    const mirror = open();
    const own = mirror.sm.appendMessage({
      role: "user",
      content: "mine",
      timestamp: 1,
    });
    assert.equal(mirror.input(own), undefined);
  });
});
