/** Where one large change stands. */
export type JobStatus = "running" | "done" | "failed";

export interface JobItem {
  id: string;
  /** The command that started it (`archive`, `category`...). */
  command: string;
  /** How many messages or conversations it was asked to change. */
  total: number;
  status: JobStatus;
  /** What it changed, once done. */
  count?: number;
  /** How it ended, as the page said (applied, nothing, timeout...). */
  outcome?: string;
  /** What `minimail undo` takes to take the whole job back. */
  ref?: string;
  /** Why it did not finish. */
  error?: string;
}

/**
 * The large changes the CLI started since MiniMail started. A change to many messages cannot make the caller wait for
 * the server to take every one, so it runs in the background and this is where its end is kept for `minimail jobs`. In
 * memory only, like the outbox: after a restart the list is empty.
 */
export class CliJobs {
  private readonly entries = new Map<string, JobItem>();
  private serial = 0;

  start(command: string, total: number): string {
    const id = `job-${++this.serial}`;
    this.entries.set(id, { id, command, total, status: "running" });
    return id;
  }

  finish(id: string, result: { outcome: string; count: number; ref?: string }): void {
    const entry = this.entries.get(id);
    if (entry) this.entries.set(id, { ...entry, status: "done", ...result });
  }

  fail(id: string, error: string): void {
    const entry = this.entries.get(id);
    if (entry) this.entries.set(id, { ...entry, status: "failed", error });
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** In the order started; only those of `ids` when given. */
  list(ids?: readonly string[]): JobItem[] {
    const all = [...this.entries.values()];
    return ids ? all.filter((item) => ids.includes(item.id)) : all;
  }

  running(ids?: readonly string[]): boolean {
    return this.list(ids).some((item) => item.status === "running");
  }
}
