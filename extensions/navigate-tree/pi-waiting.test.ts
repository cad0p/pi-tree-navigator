import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { neverSent, sendWaitingMessages, WAITING_KIND } from "./pi-waiting.ts";

/** A stand-in for pi's screen: a list that is emptied before it is sent. */
function screenOf() {
  let fail = () => {};
  const sent: string[] = [];
  const sm = SessionManager.inMemory();
  class Session {
    isCompacting = false;
    _branchSummaryAbortController: AbortController | undefined;
    sessionManager = sm;
    navigateTree() {
      this._branchSummaryAbortController = new AbortController();
      return new Promise<never>((_resolve, reject) => {
        fail = () => {
          this._branchSummaryAbortController = undefined;
          reject(new Error("the summary failed"));
        };
      });
    }
    async abort() {
      fail();
    }
  }
  class Screen {
    list: string[] = [];
    session = new Session();
    queueCompactionMessage(text: string, _mode: "steer" | "followUp") {
      this.list.push(text);
    }
    async flushCompactionQueue() {
      const list = this.list;
      this.list = [];
      sent.push(...list);
    }
  }
  sendWaitingMessages(Screen.prototype as never, Session.prototype);
  sendWaitingMessages(Screen.prototype as never, Session.prototype);
  const screen = new Screen();
  const move = () => void screen.session.navigateTree().catch(() => {});
  const end = async () => {
    fail();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { screen, sent, sm, move, end };
}

describe("a message written while /tree summarizes", () => {
  it("goes out once when the summary fails, in order", async () => {
    const { screen, sent, sm, move, end } = screenOf();
    move();
    screen.queueCompactionMessage("one", "steer");
    screen.queueCompactionMessage("two", "steer");
    assert.deepEqual(sent, []);
    assert.deepEqual(neverSent(sm.getEntries()), ["one", "two"]);
    await end();
    assert.deepEqual(sent, ["one", "two"]);
  });

  it("does not go into a session that closes", async () => {
    const { screen, sent, sm, move } = screenOf();
    move();
    screen.queueCompactionMessage("one", "steer");
    await screen.session.abort();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(sent, []);
    assert.deepEqual(neverSent(sm.getEntries()), ["one"]);
  });

  it("goes out when the session can't be written", async () => {
    const { screen, sent, sm, move, end } = screenOf();
    sm.appendCustomEntry = () => {
      throw new Error("ENOSPC");
    };
    move();
    screen.queueCompactionMessage("one", "steer");
    await end();
    assert.deepEqual(sent, ["one"]);
  });

  it("leaves a compaction's messages to pi", async () => {
    const { screen, sent, sm } = screenOf();
    screen.session.isCompacting = true;
    screen.queueCompactionMessage("one", "steer");
    await new Promise((resolve) => setTimeout(resolve, 5));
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
    // One text holds the other.
    assert.deepEqual(
      left(["waits", "yes do it"], ["waits", "yes"], ["says", "yes do it"]),
      ["yes"],
    );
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
