/** What other hooks changed in a request, and a changed prompt in words. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { changesOf, changeText } from "./prompt-front.ts";

const message = (role: string, content: string, timestamp: number) =>
  ({ role, content, timestamp }) as unknown as Message;

describe("what the hooks before it made of a request", () => {
  const [s, q1, a1, q2, a2] = [
    message("system", "s", 0),
    message("user", "q1", 1),
    message("assistant", "a1", 2),
    message("user", "q2", 3),
    message("assistant", "a2", 4),
  ] as const;
  const own = [s, q1, a1, q2, a2];
  const other = { ...q2, content: "x" } as Message;
  const added = message("user", "new", 9);
  const cases: [string, Message[], [Message, Message[]][]][] = [
    ["nothing", own, []],
    ["the last message taken out", [s, q1, a1, q2], [[a2, []]]],
    [
      "the whole end taken out",
      [s, q1],
      [
        [a1, []],
        [q2, []],
        [a2, []],
      ],
    ],
    [
      "the middle taken out, and the next message rewritten",
      [s, other, a2],
      [
        [q1, []],
        [a1, []],
        [q2, [other]],
      ],
    ],
    [
      "one message left of all",
      [s, q2],
      [
        [q1, []],
        [a1, []],
        [a2, []],
      ],
    ],
    ["one added in between", [s, q1, a1, added, q2, a2], [[q2, [added, q2]]]],
    ["one added at the end", [...own, added], [[a2, [a2, added]]]],
  ];
  for (const [name, given, wanted] of cases) {
    it(name, () => {
      const changes = changesOf(own, given);
      assert.deepEqual([...(changes ?? [])], wanted);
      assert.deepEqual(
        own.flatMap((m) => changes?.get(m) ?? [m]),
        given,
      );
    });
  }

  it("says so when nothing of the chat is left", () => {
    assert.equal(changesOf(own, [added]), undefined);
  });
});

describe("a changed system prompt in words", () => {
  const prompt = (
    sections: Record<string, string>,
    toolsAdded: { name: string; description: string }[] = [],
  ) =>
    ({
      ...message("system", "", 0),
      sections,
      toolsAdded,
    }) as unknown as Message;
  const read = { name: "read", description: "Reads" };
  const bash = { name: "bash", description: "Runs" };

  it("names sections that are new, changed and gone", () => {
    const text = changeText(
      prompt({ stays: "same", changed: "old words", gone: "left" }),
      prompt({ stays: "same", changed: "new words", added: "came" }),
    );
    assert.match(text ?? "", /section "changed" now reads:\n\nnew words/);
    assert.match(text ?? "", /section "added" now reads:\n\ncame/);
    assert.match(text ?? "", /section "gone" no longer holds/);
    assert.doesNotMatch(text ?? "", /same|old words/);
  });

  it("names the parts of a section that are new and gone", () => {
    const long = "word ".repeat(100);
    const text = changeText(
      prompt({ docs: `### a\n${long}\n### b\nleft` }),
      prompt({ docs: `### c\ncame\n### a\n${long}` }),
    );
    assert.match(text ?? "", /### c\ncame/);
    assert.match(text ?? "", /no longer hold: b/);
    assert.doesNotMatch(text ?? "", /word/);
  });

  it("is empty when parts or tools only changed places", () => {
    assert.equal(
      changeText(
        prompt({ docs: "### a\none\n### b\ntwo" }, [read, bash]),
        prompt({ docs: "### b\ntwo\n### a\none" }, [bash, read]),
      ),
      "",
    );
  });

  it("can't be said when the tools differ", () => {
    assert.equal(
      changeText(prompt({}, [read]), prompt({}, [read, bash])),
      undefined,
    );
  });
});
