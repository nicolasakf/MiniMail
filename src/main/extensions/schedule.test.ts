import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExtensionGrants, ExtensionManifest } from "@shared/extensions";
import { localDayKey, scheduledOutputSchema, TabScheduler } from "./schedule";
import { starter } from "./starter";
import type { SavedTab } from "./store";

const schedulers: TabScheduler[] = [];

afterEach(() => {
  for (const s of schedulers.splice(0)) s.stop();
  vi.useRealTimers();
});

const baseGrants: ExtensionGrants = {
  ai: [],
  readBody: false,
  downloadBody: false,
  readAttachments: false,
  background: true,
  schedule: true,
  notifications: true,
  actions: [],
  backgroundActions: [],
};

function makeTab(overrides: {
  enabled?: boolean;
  lastScheduled?: string;
  manifest?: Partial<ExtensionManifest>;
  grants?: Partial<ExtensionGrants>;
} = {}): SavedTab {
  return {
    version: 4,
    enabled: overrides.enabled ?? true,
    since: 1000,
    handled: [],
    state: {},
    lastScheduled: overrides.lastScheduled,
    bundle: {
      manifest: {
        ...starter,
        background: true,
        schedule: "daily",
        notifications: true,
        ...overrides.manifest,
      },
      source: "function render() { return { html: '' }; }",
    },
    grants: {
      ...baseGrants,
      ...overrides.grants,
    },
  };
}

describe("localDayKey and scheduledOutputSchema", () => {
  it("formats local calendar dates as YYYY-MM-DD with zero-padding", () => {
    expect(localDayKey(new Date(2026, 0, 5, 0, 1, 0))).toBe("2026-01-05");
    expect(localDayKey(new Date(2026, 11, 31, 23, 59, 59))).toBe("2026-12-31");
  });

  it("validates onSchedule output and defaults omitted result to an empty object", () => {
    expect(scheduledOutputSchema.parse({ state: { count: 2 }, result: { notification: "2 renewals due" } })).toEqual({
      state: { count: 2 },
      result: { notification: "2 renewals due" },
    });
    expect(scheduledOutputSchema.parse({ state: { seen: true } })).toEqual({
      state: { seen: true },
      result: {},
    });
    expect(scheduledOutputSchema.safeParse({ state: {}, result: { notification: 42 } }).success).toBe(false);
    expect(scheduledOutputSchema.safeParse({ state: "bad", result: {} }).success).toBe(false);
  });
});

describe("TabScheduler", () => {
  it("runs eligible daily tabs once per local calendar day and fires again on the next day", async () => {
    let clock = new Date(2026, 11, 12, 9, 0, 0);
    const tab = makeTab();
    const runTab = vi.fn(async (_id: string, today: string) => {
      tab.lastScheduled = today;
    });

    const scheduler = new TabScheduler({
      ready: () => true,
      tabs: () => [{ id: "tab-1", tab }],
      runTab,
      now: () => clock,
    });
    schedulers.push(scheduler);

    await scheduler.tick();
    expect(runTab).toHaveBeenCalledTimes(1);
    expect(runTab).toHaveBeenLastCalledWith("tab-1", "2026-12-12");

    // Later the same day -> does not run again.
    clock = new Date(2026, 11, 12, 22, 30, 0);
    await scheduler.tick();
    expect(runTab).toHaveBeenCalledTimes(1);

    // Next local calendar day -> runs once more.
    clock = new Date(2026, 11, 13, 0, 5, 0);
    await scheduler.tick();
    expect(runTab).toHaveBeenCalledTimes(2);
    expect(runTab).toHaveBeenLastCalledWith("tab-1", "2026-12-13");
  });

  it("skips when not ready and runs once ready becomes true", async () => {
    let online = false;
    const tab = makeTab();
    const runTab = vi.fn(async (_id: string, today: string) => {
      tab.lastScheduled = today;
    });

    const scheduler = new TabScheduler({
      ready: () => online,
      tabs: () => [{ id: "tab-1", tab }],
      runTab,
      now: () => new Date(2026, 11, 12, 10, 0, 0),
    });
    schedulers.push(scheduler);

    await scheduler.tick();
    expect(runTab).not.toHaveBeenCalled();

    online = true;
    await scheduler.tick();
    expect(runTab).toHaveBeenCalledTimes(1);
  });

  it("skips disabled tabs and tabs missing background grant, schedule grant, or daily manifest", async () => {
    const tabs = [
      { id: "disabled", tab: makeTab({ enabled: false }) },
      { id: "no-background", tab: makeTab({ grants: { background: false } }) },
      { id: "no-schedule-grant", tab: makeTab({ grants: { schedule: false } }) },
      { id: "no-manifest-schedule", tab: makeTab({ manifest: { schedule: undefined } }) },
      { id: "eligible", tab: makeTab() },
    ];
    const runTab = vi.fn(async () => {});

    const scheduler = new TabScheduler({
      ready: () => true,
      tabs: () => tabs,
      runTab,
      now: () => new Date(2026, 11, 12, 12, 0, 0),
    });
    schedulers.push(scheduler);

    await scheduler.tick();
    expect(runTab).toHaveBeenCalledTimes(1);
    expect(runTab).toHaveBeenCalledWith("eligible", "2026-12-12");
  });

  it("does not replay on the same day after a restart when lastScheduled matches today", async () => {
    const now = () => new Date(2026, 11, 12, 14, 0, 0);
    const persisted = makeTab({ lastScheduled: "2026-12-12" });
    const runTab = vi.fn(async () => {});

    const restarted = new TabScheduler({
      ready: () => true,
      tabs: () => [{ id: "tab-1", tab: persisted }],
      runTab,
      now,
    });
    schedulers.push(restarted);

    await restarted.tick();
    expect(runTab).not.toHaveBeenCalled();
  });

  it("isolates per-tab errors so a failing tab never blocks subsequent tabs", async () => {
    const tabA = makeTab({ manifest: { name: "Broken tab" } });
    const tabB = makeTab({ manifest: { name: "Healthy tab" } });
    const runTab = vi.fn(async (id: string, today: string) => {
      if (id === "tab-a") throw new Error("guest script threw");
      tabB.lastScheduled = today;
    });

    const scheduler = new TabScheduler({
      ready: () => true,
      tabs: () => [
        { id: "tab-a", tab: tabA },
        { id: "tab-b", tab: tabB },
      ],
      runTab,
      now: () => new Date(2026, 11, 12, 15, 0, 0),
    });
    schedulers.push(scheduler);

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(runTab).toHaveBeenCalledTimes(2);
    expect(runTab).toHaveBeenNthCalledWith(1, "tab-a", "2026-12-12");
    expect(runTab).toHaveBeenNthCalledWith(2, "tab-b", "2026-12-12");
    expect(tabB.lastScheduled).toBe("2026-12-12");
  });

  it("polls on its interval after start() and halts cleanly on stop()", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 12, 23, 50, 0));

    const tab = makeTab();
    const runTab = vi.fn(async (_id: string, today: string) => {
      tab.lastScheduled = today;
    });

    const scheduler = new TabScheduler({
      ready: () => true,
      tabs: () => [{ id: "tab-1", tab }],
      runTab,
      intervalMs: 15 * 60 * 1000,
    });
    schedulers.push(scheduler);

    scheduler.start();
    // Immediate tick fires for 2026-12-12.
    await Promise.resolve();
    expect(runTab).toHaveBeenCalledTimes(1);
    expect(runTab).toHaveBeenLastCalledWith("tab-1", "2026-12-12");

    // Advance 15 minutes across midnight into 2026-12-13 -> fires for the new day.
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(runTab).toHaveBeenCalledTimes(2);
    expect(runTab).toHaveBeenLastCalledWith("tab-1", "2026-12-13");

    // Stop scheduler and advance a full day -> never fires again.
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(runTab).toHaveBeenCalledTimes(2);
    await scheduler.tick();
    expect(runTab).toHaveBeenCalledTimes(2);
  });
});
