/** Where one `send` stands. */
export type OutboxStatus = "waiting" | "sending" | "sent" | "scheduled" | "rejected" | "opened" | "withdrawn" | "failed";

export interface OutboxItem {
  draftId: string;
  subject: string;
  /** Everyone it goes to, hidden copies included. */
  to: string[];
  status: OutboxStatus;
  scheduledFor?: string;
  /** Why it did not go out. */
  error?: string;
}

interface Entry {
  item: OutboxItem;
  stop: AbortController;
}

/** Still to be answered, or on its way: the draft is spoken for. */
export const isPending = (status: OutboxStatus | undefined): boolean => status === "waiting" || status === "sending";

/**
 * What became of each `send` since MiniMail started. `send` returns without waiting for the person, so that
 * several pile up in the app; this is where each answer is kept for `minimail outbox` to tell. In memory only,
 * like the list of drafts the CLI wrote: nothing waits across a restart.
 */
export class CliOutbox {
  private readonly entries = new Map<string, Entry>();
  private line: Promise<unknown> = Promise.resolve();

  /**
   * Starts on a draft. Null while it is still waiting or going out, so that it cannot be sent twice. The signal
   * fires if the request is taken back before the person answered.
   */
  start(item: Omit<OutboxItem, "status" | "error">, status: "waiting" | "sending"): AbortSignal | null {
    if (isPending(this.statusOf(item.draftId))) return null;
    const stop = new AbortController();
    // Moved to the end: the list is in the order asked.
    this.entries.delete(item.draftId);
    this.entries.set(item.draftId, { item: { ...item, status }, stop });
    return stop.signal;
  }

  statusOf(draftId: string): OutboxStatus | undefined {
    return this.entries.get(draftId)?.item.status;
  }

  set(draftId: string, status: OutboxStatus, error?: string): void {
    const entry = this.entries.get(draftId);
    if (entry) entry.item = { ...entry.item, status, ...(error ? { error } : {}) };
  }

  /** Takes back a request nobody has answered yet. False when there is none. */
  withdraw(draftId: string): boolean {
    const entry = this.entries.get(draftId);
    if (entry?.item.status !== "waiting") return false;
    this.set(draftId, "withdrawn");
    entry.stop.abort();
    return true;
  }

  withdrawAll(): void {
    for (const draftId of this.entries.keys()) this.withdraw(draftId);
  }

  /** In the order asked; only those of `draftIds` when given. */
  list(draftIds?: readonly string[]): OutboxItem[] {
    const all = [...this.entries.values()].map((entry) => entry.item);
    return draftIds ? all.filter((item) => draftIds.includes(item.draftId)) : all;
  }

  /** Messages the person allowed go out one after another, so allowing many at once does not open a connection for each. */
  inTurn(job: () => Promise<void>): Promise<void> {
    const run = this.line.then(job);
    // expected: the caller hears of a failure; it only must not hold up the ones behind it.
    this.line = run.catch(() => undefined);
    return run;
  }
}
