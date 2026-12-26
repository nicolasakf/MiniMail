import { describe, expect, it, vi } from "vitest";

import { snoozeChoices, snoozeTimeLabel, tomorrowMorning } from "./snooze-times";

const NOW = new Date(2026, 10, 18, 12);

describe("snooze choices", () => {
  it("offers the times of Send later, a picked one, and an end only when there is something to end", () => {
    const handlers = { onSnooze: vi.fn(), onPick: vi.fn() };
    expect(snoozeChoices(handlers, NOW).map((choice) => choice.id)).toEqual([
      "snooze:hour", "snooze:evening", "snooze:tomorrow", "snooze:weekend", "snooze:week", "snooze:pick",
    ]);
    const onStop = vi.fn();
    expect(snoozeChoices({ ...handlers, onStop }, NOW).at(-1)?.id).toBe("snooze:stop");
    snoozeChoices(handlers, NOW)[2]!.run();
    expect(handlers.onSnooze).toHaveBeenCalledWith(tomorrowMorning(NOW));
  });

  it("gives tomorrow at nine", () => {
    expect(new Date(tomorrowMorning(NOW))).toEqual(new Date(2026, 10, 19, 9));
  });

  it("names a moment as briefly as it can", () => {
    const label = (day: number) => snoozeTimeLabel(new Date(2026, 10, day, 9).getTime(), NOW);
    expect(label(18)).toMatch(/^today, /);
    expect(label(19)).toMatch(/^tomorrow, /);
    expect(label(17)).toMatch(/^yesterday, /);
    expect(label(21)).toMatch(/^Saturday, /);
    expect(label(30)).toMatch(/^Nov 30, /);
    expect(snoozeTimeLabel(new Date(2027, 0, 4, 9).getTime(), NOW)).toMatch(/2027/);
  });
});
