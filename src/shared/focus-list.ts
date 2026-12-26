import { iconFor } from "./categories";
import { logoRequestFor, type LogoRequest } from "./logos";
import { conversationFolder, type Thread } from "./threads";
import type { Category, MailFolder } from "./types";

/** Key of the collapsible "Pinned" heading, between the category rows and the date sections. */
export const PINNED_SECTION = "section:pinned";

/** Key of the collapsible "Minimized" heading that follows the category rows (horizontal layout). */
export const MINIMIZED_SECTION = "section:minimized";

/** Key of the "Back from snooze" heading, at the very top of the Inbox list. It does not fold. */
export const BACK_SECTION = "section:back-from-snooze";

/** Key of the collapsible "Snoozed" heading, after Pinned and before the date sections. */
export const SNOOZED_SECTION = "section:snoozed";

/** Buckets shown as one row that opens its own list: one per user category (a category id). */
export type GroupKind = string;

/** One sender "chip" on a collapsed group row (e.g. "Amazon.com 3"). */
export interface SenderChip {
  key: string;
  name: string;
  email: string;
  count: number;
  unread: boolean;
  /** Which logo or photo lookup this sender qualifies for; null means initials. */
  logo: LogoRequest | null;
  /** The sender's most recent conversation in the group: what clicking the chip opens. */
  threadId: string;
  /** That conversation's latest message and its date, for what a card shows about it (a code). */
  messageId: string;
  date: string;
  /** The folder that conversation is in (`conversationFolder`): Archive, Trash and Spam are marked on the chip. */
  folder: MailFolder;
  /** The account that conversation belongs to, to look up its muted senders. */
  accountId: string;
}

/** A category row of the Focused List. */
export type GroupListItem = GroupDef & {
  type: "group";
  key: string;
  count: number;
  hasUnread: boolean;
  /** How many of the group's conversations are unread. */
  unreadCount: number;
  /** Older stored mail has not been read yet, so the counts can still grow: they show a "+". */
  more: boolean;
  chips: SenderChip[];
  /** A minimized category listed under its heading: a slim row without sender chips. */
  slim?: boolean;
};

/** "12" or "12+": a count that older mail not read yet can still raise. */
export function countText(count: number, more: boolean): string {
  return more ? `${count}+` : String(count);
}

/** "12 conversations · 3 unread", for a tooltip or a label. */
export function groupDetail(group: Pick<GroupListItem, "count" | "unreadCount" | "more">): string {
  const noun = group.count === 1 && !group.more ? "conversation" : "conversations";
  const unread = group.unreadCount > 0 ? ` · ${countText(group.unreadCount, group.more)} unread` : "";
  return `${countText(group.count, group.more)} ${noun}${unread}`;
}

export type ListItem =
  | {
      type: "section";
      key: string;
      label: string;
      /** Set on the Pinned, Minimized and date headings: clicking one hides or shows what is under it. */
      collapsible?: { collapsed: boolean; count: number };
      /** On the Minimized heading: the minimized categories, drawn as icons on the heading while it is folded. */
      docked?: readonly GroupListItem[];
      /** "highlight" is a heading that asks for attention (Back from snooze). */
      tone?: "highlight";
      /** How many conversations are under a heading that does not fold. */
      count?: number;
    }
  /** `at` is the date the row shows when the list does not go by its latest message's (a reminder's). */
  | { type: "thread"; key: string; thread: Thread; at?: string }
  | GroupListItem;

/** What a group row shows about its bucket. */
export interface GroupDef {
  kind: GroupKind;
  label: string;
  /** The category's hue. */
  hue: number | null;
  /** The category's Lucide icon name; null when none is set. */
  icon: string | null;
}

/** The buckets of the Focused List in display order: the user's categories. */
export function groupDefs(categories: readonly Category[]): GroupDef[] {
  return categories.map((category) => ({
    kind: category.id,
    label: category.name,
    hue: category.hue,
    icon: iconFor(category) ?? null,
  }));
}

export interface FocusedListOptions {
  now: Date;
  /** The user's categories, in display order. Threads whose category is gone count as people. */
  categories: readonly Category[];
  /** Hide the conversations under the Pinned heading, leaving only the heading. */
  pinnedCollapsed?: boolean;
  /** Keys of the date headings (`section:today`, ...) whose conversations are hidden. */
  collapsedSections?: ReadonlySet<string>;
  /** Older mail is still to be read: conversations before this date wait for it (see `older-mail.ts`). */
  since?: number;
  /** The date a conversation is listed by, when that is not its latest message's (see `listedAt` in `snooze.ts`). */
  dateOf?: (thread: Thread) => string;
}

const latestDate = (thread: Thread): string => thread.latest.date;

interface Section {
  key: string;
  label: string;
  /** Lower sorts first (more recent). */
  order: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Local midnight of the given date, as a timestamp. */
function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Local midnight of the Sunday that starts the calendar week containing `date`, shifted back `weeksAgo` weeks. */
function startOfWeek(date: Date, weeksAgo = 0): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - date.getDay() - 7 * weeksAgo).getTime();
}

/**
 * Maps a date to the list sections: Today, Yesterday, This Week, Last Week (calendar weeks, Sunday
 * to Saturday), then one section per month of the current year, then one per earlier year.
 * Future-dated mail is treated as Today.
 */
export function sectionFor(iso: string, now: Date): Section {
  return sectionLookup(now)(iso);
}

/** All the rows of a list share local calendar boundaries and month labels. */
function sectionLookup(now: Date): (iso: string) => Section {
  const today = startOfDay(now);
  const thisWeek = startOfWeek(now);
  const lastWeek = startOfWeek(now, 1);
  const months = new Map<number, Section>();
  let monthFormat: Intl.DateTimeFormat | undefined;
  return (iso) => {
    const date = new Date(iso);
    const day = startOfDay(date);
    const days = Math.round((today - day) / DAY_MS);
    if (days <= 0) return { key: "today", label: "Today", order: 0 };
    if (days === 1) return { key: "yesterday", label: "Yesterday", order: 1 };
    if (day >= thisWeek) return { key: "this-week", label: "This Week", order: 2 };
    if (day >= lastWeek) return { key: "last-week", label: "Last Week", order: 3 };

    const year = date.getFullYear();
    if (year < now.getFullYear()) {
      return { key: `year-${year}`, label: String(year), order: 100 + (now.getFullYear() - year) };
    }
    const month = date.getMonth();
    let section = months.get(month);
    if (!section) {
      monthFormat ??= new Intl.DateTimeFormat("en-US", { month: "long" });
      section = {
        key: `month-${year}-${month}`,
        label: monthFormat.format(date),
        order: 10 + Math.max(0, now.getMonth() - month),
      };
      months.set(month, section);
    }
    return section;
  };
}

/**
 * Appends the date sections to `result`, newest first. A heading whose key is in `collapsed`
 * stays (with the count of what it hides) and its conversations are left out.
 */
function pushDateSections(
  result: ListItem[],
  threads: readonly Thread[],
  now: Date,
  since: number | undefined,
  collapsed: ReadonlySet<string> | undefined,
  dateOf: (thread: Thread) => string = latestDate,
): void {
  const lookup = sectionLookup(now);
  const sections = new Map<string, { section: Section; items: ListItem[] }>();
  for (const thread of threads) {
    const date = dateOf(thread);
    if (since !== undefined && Date.parse(date) < since) continue;
    const section = lookup(date);
    let bucket = sections.get(section.key);
    if (!bucket) {
      bucket = { section, items: [] };
      sections.set(section.key, bucket);
    }
    bucket.items.push({ type: "thread", key: thread.id, thread, ...(date === thread.latest.date ? {} : { at: date }) });
  }
  const ordered = [...sections.values()].sort((a, b) => a.section.order - b.section.order);
  for (const { section, items } of ordered) {
    const key = `section:${section.key}`;
    const folded = collapsed?.has(key) ?? false;
    result.push({
      type: "section",
      key,
      label: section.label,
      collapsible: { collapsed: folded, count: items.length },
    });
    if (!folded) result.push(...items);
  }
}

/** One chip per distinct sender, most recent sender first. */
function buildChips(threads: readonly Thread[]): SenderChip[] {
  const chips = new Map<string, SenderChip>();
  for (const thread of threads) {
    const { name, email } = thread.latest.from;
    const key = email.toLowerCase();
    const existing = chips.get(key);
    if (existing) {
      existing.count += 1;
      existing.unread = existing.unread || thread.unread;
    } else {
      chips.set(key, {
        key,
        name: name || email,
        email,
        count: 1,
        unread: thread.unread,
        logo: logoRequestFor(thread.latest),
        // Threads arrive newest first, so the first one seen for a sender is its latest.
        threadId: thread.id,
        messageId: thread.latest.id,
        date: thread.latest.date,
        folder: conversationFolder(thread),
        accountId: thread.accountId,
      });
    }
  }
  return [...chips.values()];
}

/**
 * Plain date-sectioned list used for every folder except the Inbox: no grouping,
 * just threads newest first under Today / Yesterday / This Week / Last Week / month / year headers.
 */
export function buildFlatList(
  threads: readonly Thread[],
  now: Date,
  /** Set to put pinned conversations under a collapsible "Pinned" heading before the date sections. */
  options: { pinnedSection?: { collapsed: boolean }; collapsedSections?: ReadonlySet<string>; since?: number; dateOf?: (thread: Thread) => string } = {},
): ListItem[] {
  const { pinnedSection, collapsedSections, since, dateOf } = options;
  const pinned = pinnedSection ? threads.filter((thread) => thread.pinned) : [];
  const result: ListItem[] = [];
  if (pinnedSection && pinned.length > 0) {
    result.push({
      type: "section",
      key: PINNED_SECTION,
      label: "Pinned",
      collapsible: { collapsed: pinnedSection.collapsed, count: pinned.length },
    });
    if (!pinnedSection.collapsed) {
      for (const thread of pinned) result.push({ type: "thread", key: thread.id, thread });
    }
  }
  pushDateSections(result, pinnedSection ? threads.filter((thread) => !thread.pinned) : threads, now, since, collapsedSections, dateOf);
  return result;
}

/**
 * Lays threads out the way Spark's "Focused List" does: sections by date, mail
 * from people as individual rows, and categorized mail (notifications, newsletters,
 * invitations, ...) collapsed into one row per bucket. Each bucket collects every thread of its
 * kind and opens the list, above the date sections (and their "Today" heading), so old
 * notifications never scatter through the list. The threads of a bucket are listed on their own
 * screen (see `threadsInGroup`). Pinned threads sit under a collapsible "Pinned" heading that
 * comes after the bucket rows and before "Today".
 *
 * `threads` must already be sorted newest first (see `groupThreads`).
 */
export function buildFocusedList(
  threads: readonly Thread[],
  options: FocusedListOptions,
): ListItem[] {
  const { now, categories, pinnedCollapsed = false, collapsedSections, since, dateOf } = options;
  const known = new Set(categories.map((category) => category.id));

  const groups = new Map<GroupKind, Thread[]>();
  const people: Thread[] = [];
  const pinned: Thread[] = [];
  for (const thread of threads) {
    if (thread.pinned) {
      pinned.push(thread);
    } else if (thread.categoryId === null || !known.has(thread.categoryId)) {
      people.push(thread);
    } else {
      // Pushed, not copied: a category can hold tens of thousands of conversations.
      const members = groups.get(thread.categoryId);
      if (members) members.push(thread);
      else groups.set(thread.categoryId, [thread]);
    }
  }

  const result: ListItem[] = [];
  for (const { kind, label, hue, icon } of groupDefs(categories)) {
    const members = groups.get(kind);
    if (!members || members.length === 0) continue;
    // Groups gather everything of their kind, so they open the list, above every date section.
    result.push({
      type: "group",
      key: `group:${kind}`,
      kind,
      label,
      hue,
      icon,
      count: members.length,
      hasUnread: members.some((t) => t.unread),
      unreadCount: members.filter((t) => t.unread).length,
      more: since !== undefined,
      chips: buildChips(members),
    });
  }

  if (pinned.length > 0) {
    result.push({
      type: "section",
      key: PINNED_SECTION,
      label: "Pinned",
      collapsible: { collapsed: pinnedCollapsed, count: pinned.length },
    });
    if (!pinnedCollapsed) {
      for (const thread of pinned) result.push({ type: "thread", key: thread.id, thread });
    }
  }

  pushDateSections(result, people, now, since, collapsedSections, dateOf);
  return result;
}

/**
 * The conversations a group row of the Focused List stands for, in the order given: the
 * unpinned ones of that category (pinned ones are listed under the Pinned heading instead).
 */
export function threadsInGroup(threads: readonly Thread[], kind: GroupKind): Thread[] {
  return threads.filter((thread) => !thread.pinned && thread.categoryId === kind);
}
