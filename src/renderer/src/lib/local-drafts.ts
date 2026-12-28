import { groupThreads, type Thread } from "@shared/threads";
import type { MessageSummary, SavedDraft } from "@shared/types";

/**
 * A draft written here is listed in Drafts as a conversation of one message, so it gets the same
 * row, selection, hover buttons and menu as a draft the mail server holds. Its message id starts
 * with this prefix so the actions can tell it apart: it is not on any server.
 */
const PREFIX = "local-draft:";

export const localDraftMessageId = (draftId: string): string => `${PREFIX}${draftId}`;

export const isLocalDraftId = (messageId: string): boolean => messageId.startsWith(PREFIX);

/** The saved draft a message id names, when it is one of these. */
export const draftIdOf = (messageId: string): string | null =>
  isLocalDraftId(messageId) ? messageId.slice(PREFIX.length) : null;

export const isLocalDraftThread = (thread: Pick<Thread, "latest">): boolean => isLocalDraftId(thread.latest.id);

/** The list entry for a saved draft; the recipients stand where a received message has its sender. */
export function draftMessage(draft: SavedDraft, owner: MessageSummary["from"]): MessageSummary {
  return {
    id: localDraftMessageId(draft.id),
    accountId: draft.accountId,
    folder: "drafts",
    threadId: localDraftMessageId(draft.id),
    from: owner,
    to: [...draft.to, ...draft.cc, ...draft.bcc],
    subject: draft.subject.trim() || "(no subject)",
    snippet: (draft.body.trim() || draft.forwarded?.text || "").replace(/\s+/g, " ").trim(),
    date: draft.savedAt,
    unread: false,
    pinned: false,
    answered: false,
    hasAttachments: Boolean(draft.attachments?.length),
    signal: "person",
    categoryId: null,
  };
}

/** The saved drafts as conversations, newest first. */
export function draftThreads(messages: readonly MessageSummary[]): Thread[] {
  return groupThreads(messages);
}

/**
 * The saved drafts that answer a message of the conversation (a reply, reply all or forward of it),
 * oldest first, so the conversation can end with them. A draft that is not a response has none.
 */
export function draftsForThread(drafts: readonly SavedDraft[], thread: Pick<Thread, "messages">): SavedDraft[] {
  const ids = new Set(thread.messages.map((message) => message.id));
  return drafts
    .filter((draft) => draft.inReplyTo !== undefined && ids.has(draft.inReplyTo.nativeId))
    .sort((a, b) => a.savedAt.localeCompare(b.savedAt));
}

/**
 * The messages a conversation opens with: anything unread, and the newest one. Opened from the Drafts
 * list (`openedDraftId`, the row's message), that draft takes the newest message's place. A draft written
 * here is not one of `messages`: then no read message opens, and its card does instead.
 */
export function initiallyExpanded(
  messages: readonly Pick<MessageSummary, "id" | "unread">[],
  openedDraftId?: string,
): Set<string> {
  const first = openedDraftId ?? messages.at(-1)?.id;
  return new Set(messages.filter((message) => message.id === first || message.unread).map((message) => message.id));
}

/**
 * The message that leads to the thread a draft belongs to, out of the conversation shown with it: the
 * newest one in the Inbox, else the newest one that is not a draft. None when there are only drafts.
 */
export function threadBehindDraft<T extends Pick<MessageSummary, "folder" | "date">>(messages: readonly T[]): T | undefined {
  const mail = messages
    .filter((message) => message.folder !== "drafts")
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  return mail.findLast((message) => message.folder === "inbox") ?? mail.at(-1);
}
