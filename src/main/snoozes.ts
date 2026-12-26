import {
  endsOnAnswer,
  snoozeFacts,
  snoozeKey,
  snoozeState,
  wasAnswered,
  type Snooze,
  type SnoozeChange,
  type SnoozeTarget,
} from "@shared/snooze";
import type { MessageSummary } from "@shared/types";

import { recordInfo, reportError } from "./events";
import { SnoozeTable } from "./snooze-table";

export interface SnoozeDeps {
  /** The main thread id of a merged conversation (`ThreadLinks.resolve`). */
  resolve: (accountId: string, threadId: string) => string;
  /** The stored messages of a conversation in Inbox, Archive and Sent, however old, without the network. */
  messages: (target: SnoozeTarget) => Promise<MessageSummary[]>;
  /** The person's own addresses, lower case. */
  own: () => ReadonlySet<string>;
  /** Lists the Inbox of these accounts live, so an answer that is on the server is known before a reminder goes off. */
  refresh: (accountIds: string[]) => Promise<unknown>;
  /** False while the computer sleeps: nothing goes off then. */
  awake: () => boolean;
  /** Awake, online and past the moment after waking. */
  ready: () => boolean;
  /** Tells the person these came back. */
  remind: (due: { snooze: Snooze; message: MessageSummary }[]) => void;
  /** Something changed: the page shows it. */
  changed: () => void;
  now?: () => number;
}

/**
 * The snoozed conversations and their clock. Records are held in memory (made by hand, so few) and written to
 * `snoozes`: a change is written first and only then kept. `check` runs on the app's timer and after every refresh. It
 * ends the ones somebody answered and brings back the ones whose time came, and it is safe to call as often as one likes.
 *
 * A record keeps the thread id it was made with. Everything handed out names the main conversation, so merging and
 * splitting need nothing here; when two records then name one conversation, the newest one counts.
 */
export class Snoozes {
  private held = new Map<string, Snooze>();
  private running = false;
  private again = false;

  constructor(
    private readonly table: SnoozeTable,
    private readonly deps: SnoozeDeps,
  ) {
    for (const snooze of table.all()) this.held.set(snoozeKey(snooze), snooze);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private resolved(target: SnoozeTarget): string {
    return `${target.accountId}:${this.deps.resolve(target.accountId, target.threadId)}`;
  }

  /** Every record, by the conversation as the page sees it. */
  private byConversation(): Map<string, Snooze> {
    const found = new Map<string, Snooze>();
    for (const snooze of this.held.values()) {
      const key = this.resolved(snooze);
      const other = found.get(key);
      if (!other || other.at < snooze.at) found.set(key, { ...snooze, threadId: this.deps.resolve(snooze.accountId, snooze.threadId) });
    }
    return found;
  }

  list(): Snooze[] {
    return [...this.byConversation().values()];
  }

  /** The record of the conversation a message belongs to. */
  of(target: SnoozeTarget): Snooze | undefined {
    if (this.held.size === 0) return undefined;
    return this.byConversation().get(this.resolved(target));
  }

  /** Whether the conversation is put away right now. */
  isWaiting(target: SnoozeTarget): boolean {
    const snooze = this.of(target);
    return snooze !== undefined && snoozeState(snooze) === "waiting";
  }

  /** Whether it is put away, or back and not looked at yet: what `is:snoozed` finds. */
  isSnoozed(target: SnoozeTarget): boolean {
    const snooze = this.of(target);
    return snooze !== undefined && snoozeState(snooze) !== "seen";
  }

  /** The records that belong to these conversations, as they are held. */
  private recordsOf(targets: readonly SnoozeTarget[]): Snooze[] {
    const wanted = new Set(targets.map((target) => this.resolved(target)));
    return [...this.held.values()].filter((snooze) => wanted.has(this.resolved(snooze)));
  }

  private write(put: readonly Snooze[], remove: readonly SnoozeTarget[]): void {
    this.table.change(put, remove);
    for (const target of remove) this.held.delete(snoozeKey(target));
    for (const snooze of put) this.held.set(snoozeKey(snooze), snooze);
    if (put.length > 0 || remove.length > 0) this.deps.changed();
  }

  /** Puts these conversations away until a moment. One already snoozed gets the new time. */
  async set(targets: readonly SnoozeTarget[], until: number): Promise<SnoozeChange> {
    const own = this.deps.own();
    const at = this.now();
    const unique = new Map(targets.map((target) => [this.resolved(target), { accountId: target.accountId, threadId: this.deps.resolve(target.accountId, target.threadId) }]));
    const after: Snooze[] = [];
    for (const target of unique.values()) {
      const facts = snoozeFacts(await this.deps.messages(target), own) ?? { newest: at, awaiting: false };
      after.push({ ...target, at, until, ...facts, firedAt: null, seenAt: null });
    }
    const before = this.recordsOf([...unique.values()]);
    this.write(after, before);
    return { before, after };
  }

  /** Forgets these conversations' snoozes: they show in the list where they are. */
  clear(targets: readonly SnoozeTarget[]): SnoozeChange {
    const before = this.recordsOf(targets);
    if (before.length > 0) this.write([], before);
    return { before, after: [] };
  }

  /** The person looked at these: the ones that are back no longer wait on top. */
  seen(targets: readonly SnoozeTarget[]): void {
    const seenAt = this.now();
    const back = this.recordsOf(targets).filter((snooze) => snoozeState(snooze) === "back");
    if (back.length > 0) this.write(back.map((snooze) => ({ ...snooze, seenAt })), []);
  }

  /** The Undo of `set` or `clear`. */
  revert(change: SnoozeChange): void {
    this.write(change.before, this.recordsOf([...change.after, ...change.before]));
  }

  dropAccount(accountId: string): void {
    this.table.dropAccount(accountId);
    for (const [key, snooze] of this.held) if (snooze.accountId === accountId) this.held.delete(key);
  }

  async check(): Promise<void> {
    if (this.held.size === 0 || !this.deps.awake()) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        await this.run();
      } while (this.again);
    } catch (error) {
      reportError("mail", "Checking the snoozed conversations failed", error);
    } finally {
      this.running = false;
    }
  }

  private due(): Snooze[] {
    const now = this.now();
    const ready = this.deps.ready();
    // "Nobody replied" can only be said once the server was asked, so such a reminder waits for the network.
    return [...this.held.values()].filter((snooze) => snooze.firedAt === null && snooze.until <= now && (ready || !snooze.awaiting));
  }

  private async run(): Promise<void> {
    await this.endAnswered();
    const accounts = [...new Set(this.due().map((snooze) => snooze.accountId))];
    if (accounts.length === 0) return;
    if (this.deps.ready()) {
      try {
        await this.deps.refresh(accounts);
      } catch (error) {
        // The reminder still goes off: the person asked for it at this time.
        reportError("mail", "Could not look for new mail before a reminder", error);
      }
      await this.endAnswered();
    }
    // Read again: the person may have changed a time, or put the computer to sleep, while the server answered.
    if (!this.deps.awake()) return;
    const firedAt = this.now();
    const fired: { snooze: Snooze; message: MessageSummary }[] = [];
    const lost: Snooze[] = [];
    for (const snooze of this.due()) {
      const messages = await this.deps.messages(snooze);
      if (this.held.get(snoozeKey(snooze)) !== snooze) continue;
      const message = messages.reduce<MessageSummary | undefined>((best, row) => (!best || Date.parse(row.date) > Date.parse(best.date) ? row : best), undefined);
      if (message) fired.push({ snooze: { ...snooze, firedAt }, message });
      else lost.push(snooze);
    }
    if (fired.length === 0 && lost.length === 0) return;
    // Saved first, so quitting right after can never announce it twice.
    this.write(fired.map(({ snooze }) => snooze), lost);
    if (lost.length > 0) {
      recordInfo("mail", `Dropped ${lost.length === 1 ? "a reminder" : `${lost.length} reminders`}`, "The conversation was deleted.");
    }
    if (fired.length > 0) this.deps.remind(fired);
  }

  /** Ends the snoozes somebody answered: the answer shows as the new mail it is. */
  private async endAnswered(): Promise<void> {
    const own = this.deps.own();
    const answered: Snooze[] = [];
    for (const snooze of [...this.held.values()].filter(endsOnAnswer)) {
      if (wasAnswered(snooze, await this.deps.messages(snooze), own) && this.held.get(snoozeKey(snooze)) === snooze) answered.push(snooze);
    }
    if (answered.length > 0) this.write([], answered);
  }
}
