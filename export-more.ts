/**
 * What Pi Roam's export says that pi's page has no place for: who wrote a
 * message, the contents of what it mentions, and what people said to each
 * other. Runs in the downloaded page after pi's own script, which it leaves as
 * it is: it adds to the messages that script draws. durable/export-page.ts
 * packs it into the page.
 *
 * Names and contents come from people: they go in as text, never as HTML.
 */

export interface MoreMention {
  readonly label: string;
  /** null: whoever downloaded the chat doesn't get them. */
  readonly parts:
    | readonly {
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }[]
    | null;
  /** Why they don't (Withheld in durable/export-clean.ts). */
  readonly why?: string;
}

export interface MoreAside {
  readonly from: string;
  readonly said: string;
  readonly sentAt: number;
}

/** What stands beside an entry of the session, by its id; "" is the chat's start. */
export type More = Readonly<
  Record<
    string,
    {
      readonly from?: string;
      readonly mentions?: readonly MoreMention[];
      readonly after?: readonly MoreAside[];
    }
  >
>;

const STYLE = `
.roam-from { font-weight: bold; }
.roam-mention { margin-top: var(--line-height); color: var(--customMessageText); }
.roam-mention summary { cursor: pointer; color: var(--customMessageLabel); font-weight: bold; overflow-wrap: anywhere; }
.roam-mention pre { margin-top: var(--line-height); font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.roam-mention img { display: block; margin-top: var(--line-height); max-width: 100%; }
.roam-aside { border: 1px dashed var(--dim); }
.roam-aside .roam-said { white-space: pre-wrap; overflow-wrap: anywhere; }
#messages { overflow-wrap: break-word; }
#messages .ansi-line { white-space: pre-wrap; }
@media print { #hamburger, .help-bar { display: none !important; } }
`;

/** The image types a message can hold; no other makes a data: link. */
const IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  if (className) made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
}

/** The line pi's page has above a message, with the name before the time. */
function fromLine(from: string, time?: string): HTMLElement {
  const line = element("div", "message-timestamp");
  line.append(element("span", "roam-from", from));
  if (time) line.append(` · ${time}`);
  return line;
}

function mentionPart({ label, parts, why }: MoreMention): HTMLElement {
  if (!parts) {
    const text =
      why === "changed" || why === "unsure"
        ? `${why === "changed" ? "it has changed since" : "nobody can tell if it has changed since"}, and nothing shows that whoever downloaded this file was in the chat by then`
        : "Pi Roam doesn't give its contents to whoever downloaded this file";
    return element(
      "div",
      "roam-mention",
      `@${label}: not in here, because ${text}`,
    );
  }
  const fold = element("details", "roam-mention");
  fold.append(element("summary", "", `@${label}`));
  // Someone's picture is part of what they said.
  fold.open = parts.some(({ type }) => type === "image");
  for (const { type, text, data, mimeType = "" } of parts) {
    if (type === "text") fold.append(element("pre", "", text));
    if (type === "image" && data && IMAGES.has(mimeType)) {
      const image = element("img", "");
      image.alt = label;
      image.src = `data:${mimeType};base64,${data}`;
      fold.append(image);
    }
  }
  return fold;
}

function asidePart({ from, said, sentAt }: MoreAside): HTMLElement {
  const box = element("div", "user-message roam-aside");
  // As pi's page writes its times.
  const time = new Date(sentAt).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  box.append(
    fromLine(`${from} (to the people here, not to the agent)`, time),
    element("div", "roam-said", said),
  );
  return box;
}

function decorate(more: More, messages: HTMLElement): void {
  const start = more[""]?.after ?? [];
  messages.prepend(...start.map(asidePart));
  for (const [id, { from, mentions = [], after = [] }] of Object.entries(
    more,
  )) {
    const node = id && document.getElementById(`entry-${id}`);
    if (!node) continue;
    if (from !== undefined) {
      const line = node.querySelector(":scope > .message-timestamp");
      if (line) line.replaceWith(fromLine(from, line.textContent ?? ""));
      else node.prepend(fromLine(from));
    }
    node.append(...mentions.map(mentionPart));
    node.after(...after.map(asidePart));
  }
}

/** The list of messages says "user:" for whoever wrote one. */
function nameInTree(more: More, tree: HTMLElement): void {
  for (const row of tree.querySelectorAll<HTMLElement>("[data-id]")) {
    const from = more[row.dataset.id ?? ""]?.from;
    const role = row.querySelector(".tree-role-user");
    if (from !== undefined && role) role.textContent = `${from}:`;
  }
}

/** On paper nothing can be unfolded. */
function unfoldForPrint(messages: HTMLElement): void {
  let opened: HTMLDetailsElement[] = [];
  addEventListener("beforeprint", () => {
    opened = [
      ...messages.querySelectorAll<HTMLDetailsElement>(
        "details.roam-mention:not([open])",
      ),
    ];
    for (const fold of opened) fold.open = true;
  });
  addEventListener("afterprint", () => {
    for (const fold of opened) fold.open = false;
  });
}

/** Does it now, and again whenever pi's script draws `parent` anew. */
function keep(parent: HTMLElement, draw: () => void): void {
  const observer = new MutationObserver(() => {
    draw();
    // Our own changes are no news.
    observer.takeRecords();
  });
  draw();
  observer.observe(parent, { childList: true });
}

function read(): More {
  const text = document.getElementById("roam-data")?.textContent?.trim();
  if (!text) return {};
  const bytes = Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as More;
}

const messages = document.getElementById("messages");
if (messages) {
  const more = read();
  document.head.append(element("style", "", STYLE));
  // When the reader picks another branch.
  keep(messages, () => decorate(more, messages));
  unfoldForPrint(messages);
  // When the reader searches or filters.
  const tree = document.getElementById("tree-container");
  if (tree) keep(tree, () => nameInTree(more, tree));
}
