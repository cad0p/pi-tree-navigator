import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { STOOD_KIND, standMessages, stoodAtEnd } from "./pi-stood.ts";
import { neverSent, WAITING_KIND } from "./pi-waiting.ts";

/**
 * A stand-in for pi's screen and session: the queues of the screen, the session
 * that is written to, and a run that ends by writing its own last word first —
 * the order pi writes them in, which the messages that stood must follow.
 */
function screenOf(waiting: string[], over?: SessionManager) {
  const sm = over ?? SessionManager.inMemory();
  class Session {
    isIdle = false;
    isStreaming = true;
    sessionManager = sm;
    /** What the run that went on started from. */
    startedFrom: readonly unknown[] | undefined;
    steered: string[] = [];
    steer(text: string) {
      this.steered.push(text);
    }
    async abort() {
      // pi's own aborted answer is written before the abort settles.
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "Operation aborted" }],
        timestamp: 2,
      } as never);
      this.isStreaming = false;
      this.isIdle = true;
    }
    abortBranchSummary() {
      // The summary's own end: nothing more is written, the session is idle.
      this.isStreaming = false;
      this.isIdle = true;
    }
    async waitForIdle() {
      while (!this.isIdle)
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    _refreshFinalizedContext() {}
    async _startRun(trigger: { messageType: string }) {
      const messages = await this._prepareRun(trigger);
      this.startedFrom = messages;
      this.isStreaming = true;
      this.isIdle = false;
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        timestamp: 3,
      } as never);
      this.isStreaming = false;
      this.isIdle = true;
    }
    async _prepareRun(trigger: { messageType: string }) {
      return [{ role: "user", content: [{ type: "text", text: "" }], trigger }];
    }
  }
  class Screen {
    session = new Session();
    sessionManager = sm;
    steering: string[] = [...waiting];
    followUp: string[] = [];
    drawn: string[] = [];
    box = "";
    defaultEditor: { onSubmit?: (text: string) => unknown } = {};
    getAllQueuedMessages() {
      return { steering: this.steering, followUp: this.followUp };
    }
    clearAllQueues() {
      const all = [...this.steering, ...this.followUp];
      this.steering = [];
      this.followUp = [];
      return all;
    }
    updatePendingMessagesDisplay() {}
    addMessageToChat(message: { content: { text: string }[] }) {
      this.drawn.push(message.content[0]?.text ?? "");
    }
    restoreQueuedMessagesToEditor(_options?: { abort?: boolean }) {
      // pi's own: everything waiting goes into one editor text.
      const all = [...this.steering, ...this.followUp];
      this.steering = [];
      this.followUp = [];
      this.box = [all.join("\n\n"), this.box]
        .filter((t) => t.trim())
        .join("\n\n");
      return all.length;
    }
    setupEditorSubmitHandler() {
      this.defaultEditor.onSubmit = (text: string) => {
        if (!text.trim()) return;
        this.box = "";
      };
    }
    renderInitialMessages() {}
    showError() {}
    ui = { requestRender() {} };
  }
  standMessages(Screen.prototype as never, Session.prototype as never);
  return { screen: new Screen(), sm };
}

/** The person's messages of the active branch, as a reader of the file sees them. */
function branchTexts(sm: SessionManager): string[] {
  return sm
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "user"
        ? [(entry.message.content as { text: string }[])[0]?.text ?? ""]
        : [],
    );
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("a message that waited when the run is stopped", () => {
  it("stands in the chat, in order, and the box is left as it was", async () => {
    const { screen, sm } = screenOf(["one", "two", "three"]);
    screen.box = "a draft";
    await screen.restoreQueuedMessagesToEditor({ abort: true });
    await settle();
    // The stopped run's own answer comes first, then the person's messages,
    // each after the two markers this file writes.
    assert.deepEqual(
      sm
        .getBranch()
        .map((entry) =>
          entry.type === "custom"
            ? `custom:${entry.customType.replace("navigate-tree-", "")}`
            : entry.type === "message"
              ? `message:${entry.message.role}`
              : entry.type,
        ),
      [
        // Written down before the run is stopped, so a close in between keeps them.
        "custom:waiting",
        "custom:waiting",
        "custom:waiting",
        // Then the stopped run's own last word, and the messages after it.
        "message:assistant",
        "custom:stood",
        "message:user",
        "custom:stood",
        "message:user",
        "custom:stood",
        "message:user",
      ],
    );
    assert.deepEqual(branchTexts(sm), ["one", "two", "three"]);
    // Nothing waits for the next start once they stand here.
    assert.deepEqual(neverSent(sm.getEntries()), []);
    assert.deepEqual(screen.drawn, ["one", "two", "three"]);
    assert.equal(screen.box, "a draft");
    assert.equal(screen.session.startedFrom, undefined);
    assert.deepEqual(screen.getAllQueuedMessages(), {
      steering: [],
      followUp: [],
    });
    assert.equal(stoodAtEnd(sm.getBranch()), 3);
    // Each text was written down as it left pi's queue, and each message has
    // its stood marker. Nothing else was written.
    assert.deepEqual(
      sm
        .getBranch()
        .filter((entry) => entry.type === "custom")
        .map((entry) => entry.customType),
      [
        WAITING_KIND,
        WAITING_KIND,
        WAITING_KIND,
        STOOD_KIND,
        STOOD_KIND,
        STOOD_KIND,
      ],
    );
  });

  it("stands also when a session-tree summary is the one stopped", async () => {
    const { screen, sm } = screenOf(["one", "two"]);
    // Opened, so the file knows the screen (pi redraws the transcript at startup).
    screen.renderInitialMessages();
    // A summary is running: no run, so nothing is streaming, and pi's Esc here
    // calls `abortBranchSummary` instead of the restore path.
    screen.session.isStreaming = false;
    screen.session.abortBranchSummary();
    await settle();
    assert.deepEqual(branchTexts(sm), ["one", "two"]);
    assert.deepEqual(screen.drawn, ["one", "two"]);
    assert.equal(screen.box, "");
    assert.equal(stoodAtEnd(sm.getBranch()), 2);
  });

  it("is not lost when the CLI is closed before the run has ended", async () => {
    const { screen, sm } = screenOf(["one", "two"]);
    // The stopped run never writes its last word: the process ends first.
    screen.session.abort = () => new Promise<void>(() => {});
    screen.restoreQueuedMessagesToEditor({ abort: true });
    await settle();
    assert.deepEqual(branchTexts(sm), []);
    // The next start finds them and puts them into the box (pi-waiting.ts).
    assert.deepEqual(neverSent(sm.getEntries()), ["one", "two"]);
  });

  it("leaves a run that is not stopped to pi", async () => {
    const { screen, sm } = screenOf(["one"]);
    screen.restoreQueuedMessagesToEditor();
    assert.equal(screen.box, "one");
    assert.deepEqual(branchTexts(sm), []);
    assert.equal(screen.session.startedFrom, undefined);
  });

  it("goes on with Enter on an empty box, once", async () => {
    const { screen, sm } = screenOf(["one", "two"]);
    await screen.restoreQueuedMessagesToEditor({ abort: true });
    await settle();
    screen.setupEditorSubmitHandler();
    await screen.defaultEditor.onSubmit?.("");
    // One run, from the messages that stood: no message of its own.
    assert.deepEqual(screen.session.startedFrom, []);
    // The answer ends it, so the line is gone and Enter is pi's again.
    assert.equal(stoodAtEnd(sm.getBranch()), 0);
    screen.session.startedFrom = undefined;
    await screen.defaultEditor.onSubmit?.("");
    assert.equal(screen.session.startedFrom, undefined);
  });

  it("does nothing on an empty box in a chat without them", async () => {
    const { screen } = screenOf([]);
    screen.setupEditorSubmitHandler();
    await screen.defaultEditor.onSubmit?.("");
    assert.equal(screen.session.startedFrom, undefined);
    assert.equal(screen.box, "");
  });

  it("still stands in a session opened again", async () => {
    const first = screenOf(["one", "two"]);
    await first.screen.restoreQueuedMessagesToEditor({ abort: true });
    await settle();
    // A new screen over the same session, as opening the file again makes.
    const again = screenOf([], first.sm);
    again.screen.session.isIdle = true;
    await settle();
    assert.equal(stoodAtEnd(first.sm.getBranch()), 2);
    again.screen.setupEditorSubmitHandler();
    await again.screen.defaultEditor.onSubmit?.("");
    assert.deepEqual(again.screen.session.startedFrom, []);
  });
});
