import { PREFETCH_BATCH } from "../body-prefetch";
import { reportSyncFailure } from "../sync-failures";

interface Queue {
  waiting: string[];
  attempted: Set<string>;
  inFlight: number;
}

/** Only the host supplies ids, from a screened result set. Never wait for the network in a tab's render queue. */
export class TabDownloads {
  private readonly queues = new Map<string, Queue>();

  constructor(
    private readonly fetch: (ids: string[], ready: () => boolean) => Promise<void>,
    private readonly ready: () => boolean,
    private readonly refresh: () => void,
  ) {}

  cancel(id: string) {
    this.queues.delete(id);
  }

  stop() {
    this.queues.clear();
  }

  remaining(id: string) {
    const queue = this.queues.get(id);
    return queue?.inFlight ? queue.waiting.length + queue.inFlight : 0;
  }

  schedule(id: string, missing: string[], retry: boolean) {
    const queue = this.queues.get(id) ?? { waiting: [], attempted: new Set<string>(), inFlight: 0 };
    this.queues.set(id, queue);
    // A failed download or eviction must not trigger a loop of writes and redraws. Refresh explicitly retries.
    if (retry) queue.attempted.clear();
    queue.waiting = missing.filter((key) => !queue.attempted.has(key));
    if (!queue.inFlight && queue.waiting.length && this.ready()) void this.drain(id, queue);
  }

  private async drain(id: string, queue: Queue) {
    const ready = () => this.queues.get(id) === queue && this.ready();
    try {
      while (queue.waiting.length && ready()) {
        const batch = queue.waiting.splice(0, PREFETCH_BATCH);
        queue.inFlight = batch.length;
        for (const key of batch) queue.attempted.add(key);
        try {
          await this.fetch(batch, ready);
        } catch (error) {
          if (ready()) reportSyncFailure("Could not download message text for a sidebar tab", error);
        }
        if (!ready()) {
          for (const key of batch) queue.attempted.delete(key);
          break;
        }
      }
    } finally {
      queue.inFlight = 0;
      if (this.queues.get(id) === queue) this.refresh();
    }
  }
}
