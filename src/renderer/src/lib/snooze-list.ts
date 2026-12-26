import { listedAt, snoozeState, type Snooze } from "@shared/snooze";
import { BACK_SECTION, MINIMIZED_SECTION, PINNED_SECTION, SNOOZED_SECTION, type ListItem } from "@shared/focus-list";
import { dropFolderDuplicates } from "@shared/dashboard";
import { conversationFolder, groupThreads, type Thread } from "@shared/threads";
import type { MailFolder, MessageSummary } from "@shared/types";

/** The Inbox list with its snoozed conversations taken out of it. */
export interface SnoozeLayout {
  /** The list as usual. One that came back and was opened is in it, by its reminder's date. */
  listed: Thread[];
  /** Back, and not opened yet: the latest reminder first. */
  back: Thread[];
  /** Put away: the next to come back first. */
  waiting: Thread[];
}

/**
 * The stored messages of the snoozed conversations as the Inbox list shows a conversation: received mail without the
 * person's replies in Sent (which the Inbox list does not load), or what was sent when nothing was received.
 */
export function snoozedThreads(rows: readonly MessageSummary[]): Thread[] {
  const received = new Set(rows.filter((row) => row.folder !== "sent").map((row) => `${row.accountId}:${row.threadId}`));
  return groupThreads(dropFolderDuplicates(rows.filter((row) => row.folder !== "sent" || !received.has(`${row.accountId}:${row.threadId}`))));
}

/**
 * Sorts the Inbox list's conversations into the three places. `stored` brings the snoozed ones the list does not hold: from
 * Sent, from a folder that is not shown, or older than what was read. `shown` tells which folders the list has and
 * `keep` is the toolbar's filter, which never hides what came back or waits.
 */
export function layOutSnoozed(
  all: readonly Thread[],
  stored: readonly Thread[],
  snoozes: ReadonlyMap<string, Snooze>,
  { shown, keep }: { shown: (folder: MailFolder) => boolean; keep: (thread: Thread) => boolean },
): SnoozeLayout {
  const listed: Thread[] = [];
  const back: Thread[] = [];
  const waiting: Thread[] = [];
  let moved = false;
  const place = (thread: Thread, isListed: boolean): void => {
    const snooze = snoozes.get(thread.id);
    const state = snooze && snoozeState(snooze);
    if (state === "back") back.push(thread);
    else if (state === "waiting") waiting.push(thread);
    else if (keep(thread) && (isListed || (state === "seen" && shown(conversationFolder(thread))))) {
      listed.push(thread);
      if (state === "seen") moved = true;
    }
  };
  for (const thread of all) place(thread, true);
  const held = new Set(all.map((thread) => thread.id));
  for (const thread of stored) if (!held.has(thread.id)) place(thread, false);

  const until = (thread: Thread): number => snoozes.get(thread.id)!.until;
  back.sort((a, b) => until(b) - until(a));
  waiting.sort((a, b) => until(a) - until(b));
  if (moved) {
    const dates = new Map(listed.map((thread) => [thread.id, Date.parse(listedAt(thread, snoozes.get(thread.id)))]));
    listed.sort((a, b) => dates.get(b.id)! - dates.get(a.id)!);
  }
  return { listed, back, waiting };
}

/** Puts "Back from snooze" on top of the list, and the foldable "Snoozed" heading before the date sections, after Pinned. */
export function withSnoozeSections(
  items: readonly ListItem[],
  layout: Pick<SnoozeLayout, "back" | "waiting">,
  snoozes: ReadonlyMap<string, Snooze>,
  snoozedOpen: boolean,
): ListItem[] {
  const { back, waiting } = layout;
  if (back.length === 0 && waiting.length === 0) return [...items];
  const rowOf = (thread: Thread): ListItem => {
    const until = snoozes.get(thread.id)?.until;
    return { type: "thread", key: thread.id, thread, ...(until === undefined ? {} : { at: new Date(until).toISOString() }) };
  };
  const top: ListItem[] =
    back.length > 0 ? [{ type: "section", key: BACK_SECTION, label: "Back from snooze", tone: "highlight", count: back.length }, ...back.map(rowOf)] : [];
  const put: ListItem[] =
    waiting.length > 0
      ? [{ type: "section", key: SNOOZED_SECTION, label: "Snoozed", collapsible: { collapsed: !snoozedOpen, count: waiting.length } }, ...(snoozedOpen ? waiting.map(rowOf) : [])]
      : [];
  const at = items.findIndex((item) => item.type === "section" && item.key !== PINNED_SECTION && item.key !== MINIMIZED_SECTION);
  const before = at < 0 ? items.length : at;
  return [...top, ...items.slice(0, before), ...put, ...items.slice(before)];
}
