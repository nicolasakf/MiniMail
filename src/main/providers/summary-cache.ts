import { parseMessageId } from "@shared/ids";
import type { MailAction, MailFolder, MessageSummary } from "@shared/types";

/** Where an Outlook folder stands in Graph's change feed (delta query), so a launch can resume from it. */
export interface DeltaState {
  /** The `@odata.deltaLink` that returns what changed since it was issued. */
  link: string;
  /** Oldest `receivedDateTime` the feed covers, or null when it covers the whole folder. */
  since: string | null;
  /** When the folder was last downloaded in full (ms since the epoch). */
  syncedAt: number;
}

/**
 * How far a folder's history has been downloaded. Once `complete`, only mail newer than `top` can be
 * missing: IMAP keeps the highest UID there, Outlook the newest `lastModifiedDateTime`.
 */
export interface HistoryMark {
  complete: boolean;
  top: string;
}

/** An extra IMAP mailbox shown inside a folder: its own numbering and how far its history has been downloaded. */
export interface MailboxState extends HistoryMark {
  uidValidity: string;
}

/** One stored row's identity and date, read without opening the row. */
export interface RowRef {
  nativeId: string;
  date: number;
}

/** What was last seen in one folder, kept between launches so the list can paint at once. */
export interface CachedFolder {
  /**
   * IMAP UIDVALIDITY when the copy was taken. UIDs only mean something while it is unchanged,
   * so a different value on the server means the copy is discarded.
   */
  uidValidity: string;
  messages: MessageSummary[];
  /** Outlook only: the feed `messages` is kept up to date from. Absent until the folder has one. */
  delta?: DeltaState;
}

/** Where one account's folder copies live. Optional: without it the provider caches in memory only. */
export interface SummaryStore {
  /** The newest rows of the folder (the list window and a little more), however many are stored. */
  load(folder: MailFolder): CachedFolder | undefined;
  /** Adds or updates these rows and the folder's numbering. Rows not given are kept: see `remove`. */
  save(folder: MailFolder, value: CachedFolder): void;
  // The rest is for the stored history; a store without it keeps only what `save` was given.
  /** One stored row, however old. */
  row?(folder: MailFolder, nativeId: string): MessageSummary | undefined;
  /** The ids of the rows saved without a preview, newest first. */
  partial?(folder: MailFolder): Promise<string[]>;
  /** Every stored row's id and date. */
  index?(folder: MailFolder): RowRef[];
  /** Adds or updates rows without touching the folder's numbering. */
  put?(folder: MailFolder, rows: readonly MessageSummary[]): void;
  /** Forgets rows that left the folder. */
  remove?(folder: MailFolder, nativeIds: readonly string[]): void;
  mark?(folder: MailFolder): HistoryMark | undefined;
  setMark?(folder: MailFolder, mark: HistoryMark | null): void;
  /** IMAP: an extra mailbox shown inside the folder; absent until it has been downloaded once. */
  mailbox?(folder: MailFolder, key: string): MailboxState | undefined;
  setMailbox?(folder: MailFolder, key: string, state: MailboxState | null): void;
  /** The keys of the extra mailboxes downloaded into the folder. */
  mailboxes?(folder: MailFolder): string[];
}

/** The provider-native id (IMAP UID) of a summary. */
export function nativeIdOf(message: MessageSummary): string | undefined {
  return parseMessageId(message.id)?.nativeId;
}

/**
 * What a cached list should look like after an action succeeded on the server, so a copy saved
 * just before the action cannot bring a moved or deleted message back on the next launch.
 */
export function patchSummaries<T extends MessageSummary>(
  messages: readonly T[],
  action: MailAction,
  folder: MailFolder,
  nativeIds: ReadonlySet<string>,
): T[] {
  const targeted = (message: T) => nativeIds.has(nativeIdOf(message) ?? "");
  const update = (change: Partial<MessageSummary>): T[] =>
    messages.map((message) => (targeted(message) ? { ...message, ...change } : message));

  switch (action) {
    case "markRead":
      return update({ unread: false });
    case "markUnread":
      return update({ unread: true });
    case "pin":
      return update({ pinned: true });
    case "unpin":
      // In the Pinned view an unpinned message is no longer part of the list.
      return folder === "pinned"
        ? messages.filter((message) => !targeted(message))
        : update({ pinned: false });
    case "archive":
    case "unarchive":
    case "trash":
    case "spam":
    case "deleteForever":
      return messages.filter((message) => !targeted(message));
  }
}
