import { dropFolderDuplicates, sameMessageKey } from "./dashboard";
import { newestFirst } from "./mail-order";
import type { MailAction, MailFolder, MessageSummary } from "./types";

export interface Thread {
  /** Stable across refreshes: `${accountId}:${threadId}`. */
  id: string;
  accountId: string;
  /** Oldest first. */
  messages: MessageSummary[];
  latest: MessageSummary;
  count: number;
  unread: boolean;
  pinned: boolean;
  /** Some message in the conversation is marked as replied to. */
  answered: boolean;
  hasAttachments: boolean;
  /** The user's category; the whole conversation shares one (see the main-process categorizer). */
  categoryId: string | null;
}

/** Orders messages oldest-first by timestamp, keeping input order for ties. */
function byDateAscending(a: MessageSummary, b: MessageSummary): number {
  return Date.parse(a.date) - Date.parse(b.date);
}

/**
 * Collapses a flat message list into conversations, newest conversation first.
 * Messages from different accounts never merge, even if thread ids collide.
 */
export function groupThreads(messages: readonly MessageSummary[]): Thread[] {
  const buckets = new Map<string, MessageSummary[]>();
  for (const message of messages) {
    const key = `${message.accountId}:${message.threadId}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(message);
    else buckets.set(key, [message]);
  }

  const threads: Thread[] = [];
  for (const [id, bucket] of buckets) {
    const sorted = bucket.length === 1 ? bucket : bucket.sort(byDateAscending);
    const latest = sorted[sorted.length - 1];
    threads.push({
      id,
      accountId: latest.accountId,
      messages: sorted,
      latest,
      count: sorted.length,
      unread: sorted.some((m) => m.unread),
      pinned: sorted.some((m) => m.pinned),
      answered: sorted.some((m) => m.answered),
      hasAttachments: sorted.some((m) => m.hasAttachments),
      categoryId: latest.categoryId,
    });
  }

  return newestFirst(threads, (thread) => thread.latest.date);
}

/**
 * The conversation as the thread view shows it: every message of it, whichever folder it is in.
 * A folder list only loads its own folder, so a conversation opened from the Inbox lacks the
 * user's replies (in Sent), and one opened from Sent lacks the mail they received. This adds the
 * messages of `others` that belong to the same conversation, oldest first. `others` joins several
 * sources (the lists, the search, the stored mail) and Gmail keeps a copy of every message in All
 * Mail (its Archive), so each message is added once, and not at all if the thread already holds it.
 * Two messages with one id would also give the view two children with one key, which React repeats.
 *
 * Only for showing: the result's messages are not what an action (archive, trash...) applies to.
 */
export function withRelatedMessages(thread: Thread, others: readonly MessageSummary[]): Thread {
  const held = new Set(thread.messages.map((message) => message.id));
  const heldKeys = new Set(thread.messages.map(sameMessageKey));
  const ofThread = others.filter((message) => `${message.accountId}:${message.threadId}` === thread.id);
  const related = dropFolderDuplicates(ofThread).filter((message) => {
    // Checked and noted in one pass: the same row can be in `others` more than once.
    if (held.has(message.id) || heldKeys.has(sameMessageKey(message))) return false;
    held.add(message.id);
    return true;
  });
  if (related.length === 0) return thread;
  const messages = [...thread.messages, ...related].sort(byDateAscending);
  return { ...thread, messages, latest: messages[messages.length - 1], count: messages.length };
}

/** The folders a conversation can be moved between, in the order menus list them. */
export const MOVE_FOLDERS = ["inbox", "archive", "spam", "trash"] as const;
export type MoveFolder = (typeof MOVE_FOLDERS)[number];

/** The folder each move action puts a message in (the other actions do not move anything). */
export const MOVE_DESTINATION: Partial<Record<MailAction, MailFolder>> = {
  archive: "archive",
  unarchive: "inbox",
  spam: "spam",
  trash: "trash",
};

/**
 * The one folder a conversation is in, for a list that mixes folders. Like Gmail: it is in
 * the Inbox while any of its messages is; otherwise where its newest message is.
 */
export function conversationFolder(thread: Pick<Thread, "messages" | "latest">): MailFolder {
  if (thread.messages.some((message) => message.folder === "inbox")) return "inbox";
  return thread.latest.folder;
}
