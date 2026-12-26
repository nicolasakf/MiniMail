import type { Thread } from "./threads";
import type { MailFolder, MessageSummary } from "./types";

/**
 * Snoozing: a conversation put away until a moment the person chose. It leaves the list, comes back in
 * "Back from snooze" with a notification when the moment comes, and comes back by itself as soon as
 * somebody answers. Snoozing a conversation whose last word was the person's own (from Sent, say) is the same
 * thing: a reminder that only comes when nobody replied.
 *
 * Nothing changes on the server. Each snoozed conversation is one record in `mail.sqlite` (`SnoozeTable`,
 * `src/main/snooze-table.ts`), kept by the main process (`Snoozes`), which also watches the clock.
 */

/** A conversation as the page and the CLI name it: a merged one by its main thread id. */
export interface SnoozeTarget {
  accountId: string;
  threadId: string;
}

export interface Snooze extends SnoozeTarget {
  /** When it was snoozed (ms). */
  at: number;
  /** When it comes back (ms). */
  until: number;
  /** The date of its newest message when it was snoozed: mail received after it is an answer. */
  newest: number;
  /** The last word was the person's own when it was snoozed, so what they wait for is a reply. */
  awaiting: boolean;
  /** When it came back (ms), or null while it waits. */
  firedAt: number | null;
  /** When the person looked at it after it came back (ms), or null. */
  seenAt: number | null;
}

/**
 * `waiting`: put away. `back`: its time came and nobody has looked at it yet. `seen`: looked at since; it sits in the
 * list by its reminder's date, and the conversation offers to snooze it again.
 */
export type SnoozeState = "waiting" | "back" | "seen";

export function snoozeState(snooze: Pick<Snooze, "firedAt" | "seenAt">): SnoozeState {
  if (snooze.firedAt === null) return "waiting";
  return snooze.seenAt === null ? "back" : "seen";
}

/** `accountId:threadId`, the id of a `Thread`. */
export function snoozeKey(target: SnoozeTarget): string {
  return `${target.accountId}:${target.threadId}`;
}

/** What a change did, so that taking it back puts every record as it was. */
export interface SnoozeChange {
  /** The records it replaced or removed. */
  before: Snooze[];
  /** The records it wrote. */
  after: Snooze[];
}

/** Folders a conversation can be snoozed in. Drafts are not mail yet, and Trash and Spam are put away already. */
export const SNOOZE_FOLDERS: readonly MailFolder[] = ["inbox", "archive", "sent", "pinned"];

export function canSnooze(folder: MailFolder): boolean {
  return SNOOZE_FOLDERS.includes(folder);
}

/** Folders whose messages belong to a snoozed conversation: what was thrown away does not bring it back. */
export const SNOOZE_MAIL: readonly MailFolder[] = ["inbox", "archive", "sent"];

const isOwn = (email: string, own: ReadonlySet<string>): boolean => own.has(email.trim().toLowerCase());

/** The part of a record that comes from the conversation's messages. `own` holds the person's addresses, lower case. */
export function snoozeFacts(messages: readonly MessageSummary[], own: ReadonlySet<string>): Pick<Snooze, "newest" | "awaiting"> | null {
  let latest: MessageSummary | undefined;
  for (const message of messages) if (!latest || Date.parse(message.date) > Date.parse(latest.date)) latest = message;
  if (!latest) return null;
  return {
    newest: Date.parse(latest.date),
    awaiting: isOwn(latest.from.email, own) && latest.to.some((contact) => !isOwn(contact.email, own)),
  };
}

/** Whether somebody else wrote in the conversation since it was snoozed. */
export function wasAnswered(snooze: Pick<Snooze, "newest">, messages: readonly MessageSummary[], own: ReadonlySet<string>): boolean {
  return messages.some((message) => Date.parse(message.date) > snooze.newest && !isOwn(message.from.email, own));
}

/**
 * Whether an answer ends this snooze. It always does, except for received mail that is back and not looked at yet: the
 * person asked to be reminded of it, so it stays on top until they open it.
 */
export function endsOnAnswer(snooze: Snooze): boolean {
  return snooze.awaiting || snoozeState(snooze) !== "back";
}

/** The date a conversation is listed by: a snoozed one that was looked at sits where its reminder came, not where its last message is. */
export function listedAt(thread: Pick<Thread, "latest">, snooze: Snooze | undefined): string {
  if (!snooze || snoozeState(snooze) !== "seen") return thread.latest.date;
  return snooze.until > Date.parse(thread.latest.date) ? new Date(snooze.until).toISOString() : thread.latest.date;
}
