import { z } from "zod";

import { reportError } from "../events";
import type { SavedTab } from "./store";

export const DEFAULT_SCHEDULE_INTERVAL_MS = 15 * 60 * 1000;

/** Zod schema for the guest `onSchedule` return value (`{ state, result: { notification? } }`). */
export const scheduledOutputSchema = z.object({
  state: z.record(z.string(), z.unknown()),
  result: z
    .object({
      notification: z.string().optional(),
    })
    .default({}),
});
export type ScheduledOutput = z.infer<typeof scheduledOutputSchema>;

/** Local calendar day key (`YYYY-MM-DD`), never UTC, so daily schedules align with the user's midnight. */
export function localDayKey(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, "0");
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface TabSchedulerDeps {
  ready(): boolean;
  tabs(): Array<{ id: string; tab: SavedTab }>;
  runTab(id: string, today: string): Promise<void>;
  now?: () => Date;
  intervalMs?: number;
}

/**
 * Runs approved daily `onSchedule` hooks for sidebar tabs at most once per local calendar day
 * while MiniMail is awake and online.
 */
export class TabScheduler {
  private readonly now: () => Date;
  private readonly intervalMs: number;
  private readonly completedDay = new Map<string, string>();
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private stopped = false;

  constructor(private readonly deps: TabSchedulerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.intervalMs = deps.intervalMs ?? DEFAULT_SCHEDULE_INTERVAL_MS;
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  tick(): Promise<void> {
    if (this.stopped || !this.deps.ready()) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    const run = this.execute().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private async execute(): Promise<void> {
    const today = localDayKey(this.now());
    for (const { id, tab } of this.deps.tabs()) {
      if (this.stopped || !this.deps.ready()) break;
      if (
        !tab.enabled ||
        !tab.grants.background ||
        !tab.grants.schedule ||
        tab.bundle.manifest.schedule !== "daily" ||
        tab.lastScheduled === today ||
        this.completedDay.get(id) === today
      ) {
        continue;
      }
      try {
        await this.deps.runTab(id, today);
        this.completedDay.set(id, today);
      } catch (error) {
        reportError("extensions", "Could not run a scheduled sidebar tab", error, {
          context: tab.bundle.manifest.name,
        });
      }
    }
  }
}
