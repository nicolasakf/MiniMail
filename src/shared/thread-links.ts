import type { Thread } from "./threads";

/**
 * Conversations the person merged by hand. A message whose server gave it another thread id than the
 * rest of its conversation (a reply from a client that dropped the headers, say) is shown under the
 * main conversation's id: the stored rows keep the server's id, and the main process rewrites it on
 * the way to the page (`ThreadLinks`, `src/main/thread-links.ts`).
 */

/** One conversation that joins another, by the thread ids the server gave them. */
export interface ThreadLinkEntry {
  accountId: string;
  /** The server's thread id of the conversation that joins. */
  thread: string;
  /** The server's thread id of the main conversation it joins. */
  main: string;
}

/** What a merge or a split changed, so that taking it back puts every link as it was. */
export interface ThreadLinkChange {
  /** The links as they were: those a merge replaced (the members of a conversation that moved to another main). */
  before: ThreadLinkEntry[];
  /** The links as they are now. */
  after: ThreadLinkEntry[];
  /**
   * The hand-picked category a merge copied to the main conversation because it had none of its own
   * (`key` is its `accountId:threadId`), and the answer it replaced, if any. Taking the merge back puts
   * that answer back while the copy is still there.
   */
  adopted?: { key: string; categoryId: string | null; previous?: { categoryId: string | null; probability: number; at: number } };
}

/**
 * The most conversations one merge takes in. Only a sanity limit on one request (like the 500 of a bulk
 * category move); a merged conversation itself has no limit on how many it holds.
 */
export const MAX_MERGE_AT_ONCE = 500;

/** Merges conversations into `main`; all are named by the thread id the page shows (a merged one by its main id). */
export interface MergeThreadsRequest {
  accountId: string;
  main: string;
  joining: string[];
}

/** Takes the conversations out of the merged one `main`: those named by the thread ids the server gave them, or all. */
export interface SplitThreadsRequest {
  accountId: string;
  main: string;
  which?: string[];
}

/** The conversation the others join: the one that started first, so a merge keeps the original's state. */
export function mergeTarget(threads: readonly Thread[]): Thread {
  const started = (thread: Thread): number => Date.parse(thread.messages[0]!.date);
  return threads.reduce((best, thread) => (started(thread) < started(best) ? thread : best));
}

/** One of the conversations a merged one is made of, as the server filed it. */
export interface OriginalConversation {
  /** The thread id the server gave it. */
  threadId: string;
  /** The subject of its oldest message. */
  subject: string;
  count: number;
  /** The one the others joined: it stays when the rest are split off. */
  main: boolean;
}

/** The conversations a merged one is made of, the main one first and then the others oldest first. */
export function originalConversations(thread: Pick<Thread, "messages">): OriginalConversation[] {
  const found = new Map<string, OriginalConversation>();
  for (const message of thread.messages) {
    const threadId = message.linkedFrom ?? message.threadId;
    const held = found.get(threadId);
    if (held) held.count += 1;
    else found.set(threadId, { threadId, subject: message.subject, count: 1, main: message.linkedFrom === undefined });
  }
  return [...found.values()].sort((a, b) => Number(b.main) - Number(a.main));
}

/** True when messages of the conversation came from other thread ids than its own. */
export function isMerged(thread: Pick<Thread, "messages">): boolean {
  return thread.messages.some((message) => message.linkedFrom !== undefined);
}

/**
 * Whether these conversations can be merged: two or more, all of one account (a merge never reaches
 * across accounts, like the grouping itself).
 */
export function canMerge(threads: readonly Pick<Thread, "accountId" | "id">[]): boolean {
  if (threads.length < 2) return false;
  return new Set(threads.map((thread) => thread.accountId)).size === 1 && new Set(threads.map((thread) => thread.id)).size === threads.length;
}

/** The label of the command, the same in every place it is offered. */
export function mergeLabel(count: number): string {
  return count > 1 ? `Merge ${count} conversations` : "Merge conversations";
}

/** What the Log and the toast say. */
export function mergedTitle(count: number): string {
  return `Merged ${count} conversations`;
}

/** The label of the command that takes a merged conversation apart, the same in every place it is offered. */
export const SPLIT_LABEL = "Split merged conversation";

/** What the Log and the toast say. */
export function splitTitle(count: number): string {
  return count > 1 ? `Split ${count} merged conversations` : "Split a merged conversation";
}
