import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { neverSent, sendWaitingMessages, WAITING_KIND } from "./pi-waiting.ts";

/** A stand-in for pi's screen: a list that is emptied before it is sent. */
function screenOf() {
  let idle = () => {};
  const sent: string[] = [];
  const sm = SessionManager.inMemory();
  class Screen {
    list: string[] = [];
    session = {
      isCompacting: true,
      _branchSummaryAbortController: new AbortController() as
        | AbortController
        | undefined,
      sessionManager: sm,
      waitForIdle: () =>
        new Promise<void>((resolve) => {
          const before = idle;
          idle = () => {
            before();
            resolve();
          };
        }),
    };
    queueCompactionMessage(text: string, _mode: "steer" | "followUp") {
      this.list.push(text);
    }
    async flushCompactionQueue() {
      const list = this.list;
      this.list = [];
      sent.push(...list);
    }
  }
  sendWaitingMessages(Screen.prototype as never);
  sendWaitingMessages(Screen.prototype as never);
  const screen = new Screen();
  const end = async () => {
    screen.session.isCompacting = false;
    idle();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { screen, sent, sm, end };
}

describe("a message written while /tree summarizes", () => {
  it("goes out once when the summary ends, in order", async () => {
    const { screen, sent, sm, end } = screenOf();
    screen.queueCompactionMessage("one", "steer");
    screen.queueCompactionMessage("two", "steer");
    assert.deepEqual(sent, []);
    assert.deepEqual(neverSent(sm.getEntries()), ["one", "two"]);
    await end();
    assert.deepEqual(sent, ["one", "two"]);
  });

  it("leaves a compaction's messages to pi", async () => {
    const { screen, sent, sm, end } = screenOf();
    screen.session._branchSummaryAbortController = undefined;
    screen.queueCompactionMessage("one", "steer");
    await end();
    assert.deepEqual(sent, []);
    assert.deepEqual(sm.getEntries(), []);
  });

  it("knows which ones never reached the chat", () => {
    const left = (...steps: [who: "waits" | "says", text: string][]) => {
      const sm = SessionManager.inMemory();
      for (const [who, text] of steps) {
        if (who === "waits") sm.appendCustomEntry(WAITING_KIND, { text });
        else {
          sm.appendMessage({ role: "user", content: text, timestamp: 1 });
        }
      }
      return neverSent(sm.getEntries());
    };
    assert.deepEqual(left(["waits", "a"], ["waits", "b"]), ["a", "b"]);
    assert.deepEqual(left(["waits", "a"], ["waits", "b"], ["says", "a"]), [
      "b",
    ]);
    // Taken back with alt+up, which joins them.
    assert.deepEqual(
      left(["waits", "a"], ["waits", "b"], ["says", "a\n\nb"]),
      [],
    );
    // A template's words are other ones in the chat.
    assert.deepEqual(left(["waits", "/fix it"], ["says", "Please mend"]), []);
    assert.deepEqual(
      left(["waits", "a"], ["says", "a"], ["says", "x"], ["waits", "b"]),
      ["b"],
    );
  });
});
