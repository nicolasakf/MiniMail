import { ThreadLinkMap } from "@shared/thread-link-map";
import type { ThreadLinkChange, ThreadLinkEntry } from "@shared/thread-links";

import { ThreadLinkTable, type ThreadLink } from "./thread-link-table";

/** What `relink` needs of a row. */
interface Linkable {
  accountId: string;
  threadId: string;
  linkedFrom?: string;
}

/**
 * The conversations the person merged by hand. A message the server filed under another thread id than
 * the rest of its conversation shows under the main conversation's id instead: the stored rows keep the
 * server's id, and every row on its way out of the main process goes through `relink`, so the page, the
 * categories, the priority and mute lists and the CLI all see one conversation.
 *
 * The links are held in memory (`ThreadLinkMap`; a few, made by hand) and written to `thread_links`. A
 * change is written first and only then kept: when the table refuses it, the merge did not happen.
 */
export class ThreadLinks {
  private readonly map = new ThreadLinkMap();

  constructor(
    private readonly table: ThreadLinkTable = new ThreadLinkTable(),
    private readonly now: () => number = Date.now,
  ) {
    this.map.load(table.all().map(({ account, thread, main }) => ({ accountId: account, thread, main })));
  }

  get empty(): boolean {
    return this.map.empty;
  }

  resolve(accountId: string, threadId: string): string {
    return this.map.resolve(accountId, threadId);
  }

  key(message: Pick<Linkable, "accountId" | "threadId">): string {
    return this.map.key(message);
  }

  relink<T extends Linkable>(rows: readonly T[]): T[] {
    return this.map.relink(rows);
  }

  threadsOf(accountId: string, threadId: string): string[] {
    return this.map.threadsOf(accountId, threadId);
  }

  entries(accountId?: string): ThreadLinkEntry[] {
    return this.map.entries(accountId);
  }

  /** Merges conversations into `main`; null when they are one already. */
  merge(accountId: string, main: string, joining: readonly string[]): ThreadLinkChange | null {
    return this.saved(this.map.merge(accountId, main, joining));
  }

  /** Takes conversations out of a merged one (the ones named, or all); null when none was in it. */
  split(accountId: string, main: string, which?: readonly string[]): ThreadLinkChange | null {
    return this.saved(this.map.split(accountId, main, which));
  }

  /** Puts the links as they were before `change`. */
  revert(change: ThreadLinkChange): void {
    const before = this.map.entries();
    this.map.revert(change);
    try {
      this.write(change, true);
    } catch (error) {
      this.restore(before);
      throw error;
    }
  }

  /** Forgets the links of a removed account. */
  dropAccount(accountId: string): void {
    this.table.dropAccount(accountId);
    this.map.dropAccount(accountId);
  }

  /** Writes a change the map has already made, and takes it back from the map when the table refuses it. */
  private saved(change: ThreadLinkChange | null): ThreadLinkChange | null {
    if (!change) return null;
    try {
      this.write(change, false);
    } catch (error) {
      this.map.revert(change);
      throw error;
    }
    return change;
  }

  /** What `change` puts in the table and takes out of it; `undo` reads it the other way round. */
  private write(change: ThreadLinkChange, undo: boolean): void {
    const at = this.now();
    const row = (entry: ThreadLinkEntry): ThreadLink => ({ account: entry.accountId, thread: entry.thread, main: entry.main, at });
    if (undo) {
      const kept = new Set(change.before.map((entry) => `${entry.accountId}\u0000${entry.thread}`));
      this.table.change(change.before.map(row), change.after.filter((entry) => !kept.has(`${entry.accountId}\u0000${entry.thread}`)).map(row));
      return;
    }
    this.table.change(change.after.map(row), change.after.length === 0 ? change.before.map(row) : []);
  }

  /** The map as it was, after a failed undo. */
  private restore(entries: readonly ThreadLinkEntry[]): void {
    for (const entry of this.map.entries()) this.map.dropAccount(entry.accountId);
    this.map.load(entries);
  }
}
