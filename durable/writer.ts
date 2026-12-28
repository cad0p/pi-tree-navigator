import type {
  ConversationId,
  EntryDraft,
  Tx,
} from "@earendil-works/pi-durable";
import type { EntryWriter } from "./host.ts";

/** A commit's writes, for the mirror. */
export function writerOf(tx: Tx): EntryWriter {
  return {
    appendEntry: async (conversationId, draft) => {
      const { id } = await tx.appendEntry(
        conversationId as ConversationId,
        draft as unknown as EntryDraft,
      );
      return { id: id as unknown as number };
    },
  };
}
