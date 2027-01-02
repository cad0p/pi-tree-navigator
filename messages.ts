/** The tree pane's words: pi's own where pi has them. */
import { navigateTreePlugin } from "./plugin.ts";

export const messages = navigateTreePlugin.messages({
  en: {
    title: "Session tree",
    exportChat: "Download chat and system prompt",
    loading: "Loading…",
    noAccess: "You can't see this chat's tree.",
    noEntries: "No entries found",
    search: "Search the tree",
    filter: "Show",
    filterDefault: "Default",
    filterNoTools: "No tools",
    filterUser: "Your messages",
    filterLabeled: "Named",
    filterAll: "All",
    user: "user:",
    assistant: "assistant:",
    summary: "[branch summary]:",
    here: "You are here",
    within: "You are in here",
    fold: "Fold",
    unfold: "Unfold",
    hides: (rows: number) => `+${rows}`,
    named: (when: string) => `Named ${when}`,
    count: (at: number, of: number) => `${at}/${of}`,
    question: "Summarize branch?",
    noSummary: "No summary",
    summarize: "Summarize",
    summarizeCustom: "Summarize with custom prompt",
    instructions: "Custom summarization instructions",
    goHere: "Go here",
    already: "Already at this point",
    moved: "Navigated to selected point",
    cancelled: "Branch summarization cancelled",
    summarizing: "Summarizing branch…",
    moving: "Going there…",
    working: "The agent is still working. Try again when it has stopped.",
    underWay:
      "Wait for the current compaction or tree navigation to finish before navigating the session tree.",
    gone: "This entry is no longer in the chat.",
    failed: (why: string) => `Summarizing failed: ${why}`,
    copy: "Copy",
    copied: "Copied selected message to clipboard",
    noText: "Selected entry has no text to copy",
    name: "Name…",
    nameLabel: "Name of this point (empty takes it away)",
    save: "Save",
    back: "Back",
    cancel: "Cancel",
    close: "Close",
    forkTitle: "Fork from a message",
    forkQuestion:
      "Fork from before this message? The rest of the chat stays in its tree.",
    forkHere: "Fork here",
    forked: "Forked here · the messages after it are kept in the tree",
    boxTaken:
      "Your message did not go back in the box: it already had text. Copy it from here.",
    forkNothing: "Nothing comes before this message.",
    allRows: "Whole tree",
    goBackHere: "Go back here",
    goBackSummary: "Go back with a summary",
    goBackMine: "With a summary, my instructions",
    openTree: "Open the session tree",
    goBack: "Go back",
    failedUnknown: "Could not go back: try again from the tree.",
  },
});

/**
 * The words of "Show in chat", in every language Pi Roam has: a catalog of
 * its own, because one has to be whole in each of its languages.
 */
export const showMessages = navigateTreePlugin.messages(
  {
    en: {
      show: "Show in chat",
      before: "Show the message before it",
      after: "Show the message after it",
    },
    de: {
      show: "Im Chat zeigen",
      before: "Nachricht davor zeigen",
      after: "Nachricht danach zeigen",
    },
    es: {
      show: "Mostrar en el chat",
      before: "Mostrar el mensaje anterior",
      after: "Mostrar el mensaje siguiente",
    },
    fr: {
      show: "Afficher dans le chat",
      before: "Afficher le message précédent",
      after: "Afficher le message suivant",
    },
    ja: {
      show: "チャットで表示",
      before: "直前のメッセージを表示",
      after: "直後のメッセージを表示",
    },
    ko: {
      show: "채팅에서 보기",
      before: "바로 앞 메시지 보기",
      after: "바로 다음 메시지 보기",
    },
    "zh-Hans": {
      show: "在聊天中显示",
      before: "显示它前面的消息",
      after: "显示它后面的消息",
    },
    "zh-Hant": {
      show: "在聊天中顯示",
      before: "顯示它前面的訊息",
      after: "顯示它後面的訊息",
    },
  },
  "show",
);
