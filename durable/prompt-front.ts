/**
 * Where the system prompt stands in a request after a jump back, so that the
 * prompt cache holds.
 *
 * pi-durable writes a changed system prompt as a system message where the chat
 * stands. A jump back leaves some of them out, and the app writes one with all
 * that differs. Anthropic gets a system message only before the next reply,
 * wherever it stands since the last one: after a jump that is after the words
 * the agent must act on (#211), so it can't stay there. Two ways are left:
 *
 * - The leading message stays as the last request before the jump had it, and
 *   what has changed since goes out as text behind the summary. The request
 *   starts with the same bytes: the cache holds.
 * - The leading message takes every change in. All that was kept is paid for
 *   once more, but the changes go out only once.
 *
 * The jump's own entry says which (`promptFront`), so every later request
 * and a restart send the same.
 */
import type { Message } from "@earendil-works/pi-ai";

type SystemMessage = Extract<Message, { role: "system" }>;
/** All system messages as one, with what holds after the last of them. */
type Current = (messages: Message[]) => Message | undefined;

/**
 * A jump back: the system messages in the leading one that stays, or undefined
 * when the leading one takes the changes in.
 */
export type Front = readonly Message[] | undefined;

export interface Placed {
  readonly messages: Message[];
  /** The system messages that the leading one stands for. */
  readonly head: readonly Message[];
  /** The prompt as the model has it after the last message. */
  readonly now: Message | undefined;
}

const isSystem = (message: Message): message is SystemMessage =>
  message.role === "system";

/** What several system messages say; one alone stays the message it is. */
function together(
  messages: readonly Message[],
  current: Current,
): Message | undefined {
  return messages.length > 1 ? current([...messages]) : messages[0];
}

/** `messages` start with the system prompt; `jumps` has the summary of each jump. */
export function placeSystem(
  messages: readonly Message[],
  jumps: ReadonlyMap<Message, Front>,
  current: Current,
): Placed {
  const [first] = messages;
  if (!first || !isSystem(first)) {
    return { messages: [...messages], head: [], now: undefined };
  }
  let head: readonly Message[] = [first];
  let out: Message[] = [];
  /** Our own texts, each with the prompt that holds after it. */
  const texts = new Map<Message, Message>();
  /** Since the last reply: the last jump, and the changes of the prompt. */
  let jump: Message | undefined;
  let changes: Message[] = [];
  const now = () => {
    let state = together(head, current);
    for (const message of out) {
      const text = texts.get(message);
      if (text) state = text;
      else if (state && isSystem(message)) state = current([state, message]);
    }
    return state;
  };
  const place = (last: Message, before: readonly Message[]) => {
    const front = jumps.get(last);
    if (!front && changes.length === 0) return;
    const system = before.filter(isSystem);
    const wanted = together(system, current);
    if (front?.length) {
      out = out.filter((m) => !changes.includes(m));
      // Another front than here: what was left out had all of this taken in.
      if (front.length !== head.length || front.some((m, i) => m !== head[i])) {
        head = front;
        out = out.filter((m) => !isSystem(m) && !texts.has(m));
      }
      const text = changeText(now(), wanted);
      if (text === "") return;
      if (text !== undefined && wanted) {
        const message: Message = {
          role: "user",
          content: [{ type: "text", text }],
          timestamp: last.timestamp,
        };
        texts.set(message, wanted);
        out.splice(out.indexOf(last) + 1, 0, message);
        return;
      }
    }
    head = system;
    out = out.filter((m) => !isSystem(m) && !texts.has(m));
  };
  messages.forEach((message, at) => {
    if (at === 0) return;
    if (message.role === "assistant") {
      if (jump) place(jump, messages.slice(0, at));
      jump = undefined;
      changes = [];
    } else if (isSystem(message)) changes.push(message);
    else if (jumps.has(message)) jump = message;
    out.push(message);
  });
  if (jump) place(jump, messages);
  const leading = together(head, current) ?? first;
  return { messages: [leading, ...out], head, now: now() };
}

const INTRO =
  "[The system prompt has changed. This is from the app, not from a person: nothing to answer here.]";

/**
 * What makes the prompt `now` out of `before`, in words: "" when nothing
 * has changed. Undefined when text can't say it (another set of tools).
 */
export function changeText(
  before: Message | undefined,
  now: Message | undefined,
): string | undefined {
  if (!before || !now || !isSystem(before) || !isSystem(now)) return undefined;
  if (JSON.stringify(before.content) !== JSON.stringify(now.content)) {
    return undefined;
  }
  const tools = ({ toolsAdded = [] }: SystemMessage) =>
    JSON.stringify(
      toolsAdded.map((tool) => [tool.name, JSON.stringify(tool)]).sort(),
    );
  if (tools(before) !== tools(now)) return undefined;
  const old = before.sections ?? {};
  const own = now.sections ?? {};
  const said: string[] = [];
  for (const [name, text] of Object.entries(own)) {
    if (typeof text !== "string" || text === old[name]) continue;
    const was = old[name];
    const words =
      typeof was === "string" ? partsText(name, was, text) : whole(name, text);
    if (words) said.push(words);
  }
  for (const name of Object.keys(old)) {
    if (typeof own[name] !== "string") {
      said.push(`The section "${name}" no longer holds.`);
    }
  }
  return said.length === 0 ? "" : [INTRO, ...said].join("\n\n");
}

const whole = (name: string, text: string) =>
  `The section "${name}" now reads:\n\n${text}`;

/** Only the parts of a section that differ; "" when they only changed places. */
function partsText(name: string, before: string, now: string): string {
  const old = partsOf(name, before);
  const own = partsOf(name, now);
  if (!old || !own) return whole(name, now);
  const changed = [...own].filter(([title, text]) => old.get(title) !== text);
  const gone = [...old.keys()].filter((title) => !own.has(title));
  const said: string[] = [];
  if (changed.length > 0) {
    said.push(
      `These parts of the section "${name}" now read as follows, its other parts stand:`,
      ...changed.map(([, text]) => text),
    );
  }
  if (gone.length > 0) {
    said.push(
      `These parts of the section "${name}" no longer hold: ${gone.map((title) => title.replace(/^#+ /, "") || "its first lines").join(", ")}`,
    );
  }
  const text = said.join("\n\n");
  return text.length < now.length ? text : whole(name, now);
}

/** A section's text by its headings; undefined when two are the same. */
function partsOf(name: string, text: string): Map<string, string> | undefined {
  const [open, close] = [`<${name}>`, `</${name}>`];
  const bare = text.trim();
  const inner =
    bare.startsWith(open) && bare.endsWith(close)
      ? bare.slice(open.length, -close.length)
      : bare;
  const parts = new Map<string, string[]>([["", []]]);
  let title = "";
  let fenced = false;
  for (const line of inner.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^#{1,6} /.test(line)) {
      title = line;
      if (parts.has(title)) return undefined;
      parts.set(title, []);
    }
    parts.get(title)?.push(line);
  }
  return new Map(
    [...parts].map(([key, lines]) => [key, lines.join("\n").trim()]),
  );
}

/** The same message, also when it was read from the store a second time. */
export function same(a: Message | undefined, b: Message | undefined): boolean {
  if (a === b) return true;
  return (
    a?.role === b?.role &&
    a?.timestamp === b?.timestamp &&
    JSON.stringify(a) === JSON.stringify(b)
  );
}

/** Another text of the same message: a hook that rewrites one keeps its time. */
function versionOf(a: Message, b: Message): boolean {
  return (
    a.role === b.role &&
    a.timestamp === b.timestamp &&
    (a.role !== "toolResult" || a.toolCallId === (b as typeof a).toolCallId)
  );
}

/**
 * What the hooks before ours made of the app's own messages: for each message
 * they changed, what stands there now. Ours builds the request anew, and without
 * this it would undo them. All of it in order is what was given, so nothing they
 * took out comes back. Undefined when nothing of the chat is left.
 */
export function changesOf(
  own: readonly Message[],
  given: readonly Message[],
): Map<Message, readonly Message[]> | undefined {
  const changes = new Map<Message, readonly Message[]>();
  let at = 0;
  let next = 0;
  let kept = 0;
  while (at < own.length && next < given.length) {
    const mine = own[at] as Message;
    const theirs = given[next] as Message;
    if (same(mine, theirs)) {
      kept++;
      at++;
      next++;
      continue;
    }
    let later = -1;
    let gone = -1;
    for (const alike of [same, versionOf]) {
      if (alike(mine, theirs)) break;
      later = given.findIndex((m, i) => i > next && alike(mine, m));
      gone = own.findIndex((m, i) => i > at && alike(m, theirs));
      if (later >= 0 || gone >= 0) break;
    }
    if (gone >= 0 && later < 0) {
      for (; at < gone; at++) changes.set(own[at] as Message, []);
      continue;
    }
    // Added before it, put in its place, or nothing in its place.
    const end =
      later >= 0 ? later : mine.role === theirs.role ? next : next - 1;
    changes.set(mine, given.slice(next, end + 1));
    if (later >= 0) kept++;
    next = end + 1;
    at++;
  }
  const last = own[at - 1];
  if (last && next < given.length) {
    changes.set(last, [...(changes.get(last) ?? [last]), ...given.slice(next)]);
  }
  for (; at < own.length; at++) changes.set(own[at] as Message, []);
  return kept === 0 && own.length !== given.length ? undefined : changes;
}
