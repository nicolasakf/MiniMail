import type { ThreadLinkChange, ThreadLinkEntry } from "./thread-links";

const placeOf = (accountId: string, thread: string): string => `${accountId}\u0000${thread}`;

/** What `relink` needs of a row. */
interface Linkable {
  accountId: string;
  threadId: string;
  linkedFrom?: string;
}

/**
 * Which conversations are merged into which, in memory (the main process keeps the same in `ThreadLinks`,
 * which also saves them; the demo uses this one alone). A joined conversation points straight at its main
 * one, never at another joined one, so a lookup is one step.
 */
export class ThreadLinkMap {
  /** A joined conversation to its link, by account and the server's thread id. */
  private readonly mains = new Map<string, ThreadLinkEntry>();
  /** A main conversation to the server's thread ids joined to it. */
  private readonly members = new Map<string, Set<string>>();

  load(entries: Iterable<ThreadLinkEntry>): void {
    for (const entry of entries) this.set(entry);
  }

  /** True while nothing is merged: every `relink` is then free. */
  get empty(): boolean {
    return this.mains.size === 0;
  }

  /** The thread id a conversation shows under: its main one when merged, else its own. */
  resolve(accountId: string, threadId: string): string {
    return this.mains.get(placeOf(accountId, threadId))?.main ?? threadId;
  }

  /** `accountId:threadId` of the conversation a message belongs to, after merging. */
  key(message: Pick<Linkable, "accountId" | "threadId">): string {
    return `${message.accountId}:${this.resolve(message.accountId, message.threadId)}`;
  }

  /**
   * The rows with the merged ones under their main conversation's thread id (`linkedFrom` keeps the
   * server's). Applying it again changes nothing. Without merges the same array comes back.
   */
  relink<T extends Linkable>(rows: readonly T[]): T[] {
    if (this.empty) return rows as T[];
    return rows.map((row) => {
      const link = this.mains.get(placeOf(row.accountId, row.threadId));
      return link ? { ...row, threadId: link.main, linkedFrom: row.linkedFrom ?? row.threadId } : row;
    });
  }

  /** The server's thread ids that make up a conversation, its main one first. */
  threadsOf(accountId: string, threadId: string): string[] {
    const main = this.resolve(accountId, threadId);
    return [main, ...(this.members.get(placeOf(accountId, main)) ?? [])];
  }

  /** Every link, or those of one account. */
  entries(accountId?: string): ThreadLinkEntry[] {
    return [...this.mains.values()].filter((entry) => accountId === undefined || entry.accountId === accountId);
  }

  /**
   * Merges conversations into `main`. All of them are named as the page sees them (a merged conversation by
   * its main id), and the ones already merged bring everything joined to them along. Null when there is
   * nothing to merge (they are already one).
   */
  merge(accountId: string, main: string, joining: readonly string[]): ThreadLinkChange | null {
    const target = this.resolve(accountId, main);
    const moving = [...new Set(joining.map((id) => this.resolve(accountId, id)))].filter((id) => id !== target);
    if (moving.length === 0) return null;
    const before: ThreadLinkEntry[] = [];
    const after: ThreadLinkEntry[] = [];
    for (const id of moving) {
      for (const member of this.members.get(placeOf(accountId, id)) ?? []) {
        before.push({ accountId, thread: member, main: id });
        after.push({ accountId, thread: member, main: target });
      }
      after.push({ accountId, thread: id, main: target });
    }
    for (const entry of after) this.set(entry);
    return { before, after };
  }

  /**
   * Takes conversations out of a merged one: the ones named (by the server's thread ids, which the page reads
   * from `linkedFrom`), or all of them. Null when none of them is joined to it.
   */
  split(accountId: string, main: string, which?: readonly string[]): ThreadLinkChange | null {
    const target = this.resolve(accountId, main);
    const joined = [...(this.members.get(placeOf(accountId, target)) ?? [])];
    const leaving = which ? joined.filter((thread) => which.includes(thread)) : joined;
    if (leaving.length === 0) return null;
    const before = leaving.map((thread): ThreadLinkEntry => ({ accountId, thread, main: target }));
    for (const entry of before) this.unset(entry.accountId, entry.thread);
    return { before, after: [] };
  }

  /** Puts the links as they were before `change`. */
  revert(change: ThreadLinkChange): void {
    const kept = new Set(change.before.map((entry) => placeOf(entry.accountId, entry.thread)));
    for (const entry of change.after) if (!kept.has(placeOf(entry.accountId, entry.thread))) this.unset(entry.accountId, entry.thread);
    for (const entry of change.before) this.set(entry);
  }

  /** Forgets the links of a removed account. */
  dropAccount(accountId: string): void {
    for (const [place, entry] of this.mains) if (entry.accountId === accountId) this.mains.delete(place);
    for (const place of this.members.keys()) if (place.startsWith(`${accountId}\u0000`)) this.members.delete(place);
  }

  private set(entry: ThreadLinkEntry): void {
    this.unset(entry.accountId, entry.thread);
    this.mains.set(placeOf(entry.accountId, entry.thread), entry);
    const group = placeOf(entry.accountId, entry.main);
    let set = this.members.get(group);
    if (!set) this.members.set(group, (set = new Set()));
    set.add(entry.thread);
  }

  /** Removes a conversation's link wherever it points now (an undo may come after later merges). */
  private unset(accountId: string, thread: string): void {
    const place = placeOf(accountId, thread);
    const entry = this.mains.get(place);
    if (!entry) return;
    this.mains.delete(place);
    const group = placeOf(accountId, entry.main);
    const set = this.members.get(group);
    set?.delete(thread);
    if (set?.size === 0) this.members.delete(group);
  }
}
