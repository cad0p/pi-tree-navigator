/**
 * What an app stores around a person's words (who sent them, what was said
 * meanwhile, the contents of what they mention) taken out of a chat's entries
 * for a download, and given back beside them as far as the person may have it.
 */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Aside, Mirror, StoredInput } from "./mirror.ts";

export interface Part {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

export interface Mention {
  readonly type: string;
  readonly subject: unknown;
  readonly label: string;
  /** Its contents as the agent got them; none: nothing was added. */
  readonly parts: readonly Part[];
}

/** An input taken apart. */
export interface Sent {
  /** Who sent it, as the app has it; undefined: the app itself. */
  readonly author: unknown;
  /** Someone else than the person who downloads. */
  readonly other: boolean;
  readonly byPerson: boolean;
  /** What the model reads before the words. */
  readonly head: readonly Part[];
  readonly said: readonly Part[];
  readonly mentions: readonly Mention[];
}

/** What a download needs of the app, for the person who asks. */
export interface ExportReader {
  /** An input taken apart; undefined for a message that is none. */
  sent(input: StoredInput, content: readonly Part[]): Sent | undefined;
  /** Whether a message between people is someone else's. */
  other(author: unknown): boolean;
  /** Whether that person may read each mention's contents now. */
  mayRead(mentions: readonly Mention[]): Promise<readonly boolean[]>;
  /**
   * Whether each mention's contents are today what the agent got then;
   * undefined: that can't be told.
   */
  unchanged(
    input: StoredInput,
    sent: Sent,
  ): Promise<readonly (boolean | undefined)[]>;
  /** Whether its contents are worth showing beside its name. */
  shows(mention: Mention): boolean;
}

/**
 * Why the person doesn't get a mention's contents: they may not open it, or
 * it isn't what the agent got any more, or nobody can tell whether it is.
 */
export type Withheld = "closed" | "changed" | "unsure";

/** What the page shows beside an entry. */
export interface Note {
  /** Who sent it, where that is to be said: null is the agent itself. */
  readonly author?: unknown;
  /** `parts` null: the person doesn't get them. */
  readonly mentions?: readonly {
    readonly label: string;
    readonly parts: readonly Part[] | null;
    /** Why they don't. */
    readonly why?: Withheld;
  }[];
  /** What people said to each other after it, which no agent answers. */
  readonly after?: readonly Omit<Aside, "after">[];
}

export interface Cleaned {
  readonly entry: SessionEntry;
  readonly note?: Note;
}

const partsOf = (content: unknown): readonly Part[] | undefined =>
  Array.isArray(content) ? content : undefined;

/** The content of a person's or another writer's message. */
function contentOf(entry: SessionEntry | undefined): unknown {
  return entry?.type === "message" && entry.message.role === "user"
    ? entry.message.content
    : undefined;
}

function withContent(
  entry: SessionEntry,
  content: readonly Part[],
): SessionEntry {
  const { message } = entry as { message: object };
  return { ...entry, message: { ...message, content } } as SessionEntry;
}

/** What pi's page draws at the message's own place. */
function isDrawn(entry: SessionEntry): boolean {
  return entry.type === "message"
    ? entry.message.role === "user" || entry.message.role === "assistant"
    : entry.type === "compaction" || entry.type === "branch_summary";
}

/** What people said to each other, by the drawn entry it stands after; "" is the chat's start. */
export function asidesByEntry(
  mirror: Mirror,
): Map<string, Omit<Aside, "after">[]> {
  const byEntry = new Map<string, Omit<Aside, "after">[]>();
  for (const { after, ...aside } of mirror.asides) {
    let entry = after === null ? undefined : mirror.sm.getEntry(after);
    while (entry && !isDrawn(entry)) {
      entry = entry.parentId ? mirror.sm.getEntry(entry.parentId) : undefined;
    }
    const id = entry?.id ?? "";
    byEntry.set(id, [...(byEntry.get(id) ?? []), aside]);
  }
  return byEntry;
}

/** A mention's contents without the two lines the app puts around them for the model. */
function unwrapped(parts: readonly Part[]): readonly Part[] {
  const first = parts.at(0)?.text?.startsWith("<mention ") ? 1 : 0;
  const last = parts.at(-1)?.text?.trim() === "</mention>" ? -1 : undefined;
  return parts.slice(first, last);
}

/** Stands for a message whose words can't be told from what is around them. */
export const UNTOLD = "(a message that can't be shown here)";
const UNTOLD_PARTS: readonly Part[] = [{ type: "text", text: UNTOLD }];

/** Whether the app put something mentioned beside the words. */
export function isWrapped(content: unknown): boolean {
  return (partsOf(content) ?? []).some(({ text }) =>
    text?.startsWith("<mention "),
  );
}

/** The person an author or a mention's subject names by id. */
function personIn(named: unknown): string | undefined {
  const person = (named as { person?: unknown } | null | undefined)?.person;
  return typeof person === "string" ? person : undefined;
}

/**
 * Takes the entries of one chat apart, for one person. They get the contents
 * of a mention when they may open it now and either were in the chat when it
 * was sent or would read the same today: what a file said before they came is
 * not theirs. That they were there shows in a message of their own, as an app
 * may not keep when somebody joined.
 */
export class Cleaner {
  readonly #mirror: Mirror;
  readonly #reader: ExportReader;
  readonly #jsonl: boolean;
  /** Whether anyone but the person has written here: then every message says who. */
  readonly named: boolean;
  /** The ids of the people in here: pi needs none of them, their names say who it is. */
  readonly #people = new Set<string>();
  readonly #may = new Map<string, Promise<boolean>>();
  /** When the person first wrote here, in milliseconds. */
  readonly #since: number;
  /** Whether an app stores what it puts around the words here. */
  #fromApp = false;

  constructor(
    mirror: Mirror,
    all: readonly SessionEntry[],
    /** How many of them are in the download. */
    end: number,
    reader: ExportReader,
    jsonl: boolean,
  ) {
    this.#mirror = mirror;
    this.#reader = reader;
    this.#jsonl = jsonl;
    let named = mirror.asides.some(({ author }) => reader.other(author));
    let since = Infinity;
    for (const { author, sentAt } of mirror.asides) {
      if (!reader.other(author)) since = Math.min(since, sentAt);
    }
    for (const [i, entry] of all.entries()) {
      const input = mirror.input(entry.id);
      const sent = this.#sent(input, contentOf(entry));
      if (!(input && sent)) continue;
      this.#fromApp = true;
      if (sent.byPerson && !sent.other) {
        since = Math.min(since, input.placedAt);
      }
      if (i < end && sent.byPerson && sent.other) named = true;
      for (const named of [
        sent.author,
        ...sent.mentions.map(({ subject }) => subject),
      ]) {
        const person = personIn(named);
        if (person) this.#people.add(person);
      }
    }
    this.named = named;
    this.#since = since;
  }

  async clean(entry: SessionEntry): Promise<Cleaned> {
    if (entry.type === "context_edit") return this.#cleanEdit(entry);
    if (entry.type === "custom_message") return { entry: this.#noIds(entry) };
    const content = contentOf(entry);
    if (content === undefined) return { entry };
    const input = this.#mirror.input(entry.id);
    const sent = this.#sent(input, content);
    if (!(input && sent)) {
      // Nobody can tell what is around the words in it.
      if ((!input && this.#fromApp) || isWrapped(content)) {
        return { entry: withContent(entry, UNTOLD_PARTS) };
      }
      return input && !this.#jsonl
        ? { entry, note: { author: null } }
        : { entry };
    }
    if (this.#jsonl) {
      return { entry: withContent(entry, await this.#around(input, sent)) };
    }
    const cleaned = withContent(entry, sent.said);
    const shows = (mention: Mention) =>
      this.#reader.shows(mention) && unwrapped(mention.parts).length > 0;
    const given = sent.mentions.some(shows)
      ? await this.#given(input, sent)
      : [];
    const mentions = sent.mentions.flatMap((mention, i) => {
      if (!shows(mention)) return [];
      const { label, parts } = mention;
      const why = given[i];
      return why === "yes"
        ? { label, parts: unwrapped(parts) }
        : { label, parts: null, why };
    });
    const note: Note = {
      ...(this.named || !sent.byPerson ? { author: sent.author ?? null } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
    };
    return Object.keys(note).length > 0
      ? { entry: cleaned, note }
      : { entry: cleaned };
  }

  /** A changed copy of an input, or the input given back whole. */
  async #cleanEdit(
    entry: Extract<SessionEntry, { type: "context_edit" }>,
  ): Promise<Cleaned> {
    const original = contentOf(this.#mirror.sm.getEntry(entry.targetId));
    const input = this.#mirror.input(entry.targetId);
    const sent = this.#sent(input, original);
    if (!entry.replacement) return { entry };
    if (!(input && sent)) {
      const untold =
        (original !== undefined && !input && this.#fromApp) ||
        isWrapped(entry.replacement.content);
      const replacement = { content: UNTOLD_PARTS };
      return {
        entry: untold ? ({ ...entry, replacement } as SessionEntry) : entry,
      };
    }
    const same =
      JSON.stringify(entry.replacement.content) === JSON.stringify(original);
    // Where the contents are in a changed copy, nobody can tell.
    const whole =
      !same &&
      (await this.#given(input, sent)).every((given) => given === "yes");
    const changed = partsOf(entry.replacement.content);
    if (whole && !changed) return { entry };
    const content = same
      ? this.#jsonl
        ? await this.#around(input, sent)
        : sent.said
      : whole && changed
        ? this.#withoutIds(changed)
        : sent.said;
    return { entry: { ...entry, replacement: { content } } as SessionEntry };
  }

  #sent(input: StoredInput | undefined, content: unknown): Sent | undefined {
    const parts = partsOf(content);
    return input && parts && this.#reader.sent(input, parts);
  }

  /** The words with what the model got around them, for pi's session file. */
  async #around(input: StoredInput, sent: Sent): Promise<readonly Part[]> {
    const given = await this.#given(input, sent);
    return [
      ...(this.named || !sent.byPerson ? this.#withoutIds(sent.head) : []),
      ...sent.said,
      ...sent.mentions.flatMap(({ parts }, i) =>
        given[i] === "yes" ? this.#withoutIds(parts) : [],
      ),
    ];
  }

  /** What the app wrote around the words, without people's ids in its tags. */
  #withoutIds(parts: readonly Part[]): readonly Part[] {
    return parts.map((part) => {
      const text = part.text?.replace(/^<(?:sender|mention) [^>]*>/, (tag) =>
        tag.replace(/ [\w-]+="([^"]*)"/g, (attribute, value: string) =>
          this.#people.has(value) ? "" : attribute,
        ),
      );
      return text === undefined ? part : { ...part, text };
    });
  }

  /** A note of an extension, which may quote a message with its tags. */
  #noIds(
    entry: Extract<SessionEntry, { type: "custom_message" }>,
  ): SessionEntry {
    const clean = (text: string) =>
      text.replace(/(<sender kind="person") person="[^"]*"/g, "$1");
    const { content } = entry;
    return {
      ...entry,
      content:
        typeof content === "string"
          ? clean(content)
          : content.map((part) =>
              part.type === "text" ? { ...part, text: clean(part.text) } : part,
            ),
    };
  }

  /** For each of an input's mentions. */
  async #given(
    input: StoredInput,
    sent: Sent,
  ): Promise<readonly ("yes" | Withheld)[]> {
    const may = await this.#mayRead(sent.mentions);
    const own = sent.byPerson && !sent.other;
    if (own || this.#since < input.sentAfter || !may.includes(true)) {
      return may.map((yes) => (yes ? "yes" : "closed"));
    }
    const same = await this.#reader.unchanged(input, sent);
    return may.map((yes, i) => {
      if (!yes) return "closed";
      if (same[i] === undefined) return "unsure";
      return same[i] ? "yes" : "changed";
    });
  }

  /** Each thing is asked once in a piece. */
  async #mayRead(mentions: readonly Mention[]): Promise<boolean[]> {
    const keyOf = ({ type, subject }: Mention) =>
      JSON.stringify([type, subject]);
    const fresh = mentions.filter(
      (mention, i) =>
        !this.#may.has(keyOf(mention)) &&
        mentions.findIndex((m) => keyOf(m) === keyOf(mention)) === i,
    );
    if (fresh.length > 0) {
      const answers = this.#reader.mayRead(fresh);
      fresh.forEach((mention, i) => {
        this.#may.set(
          keyOf(mention),
          answers.then((all) => all[i] === true),
        );
      });
    }
    return Promise.all(
      mentions.map((mention) => this.#may.get(keyOf(mention)) ?? false),
    );
  }
}
