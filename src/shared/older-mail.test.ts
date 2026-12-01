import { describe, expect, it } from "vitest";

import { MAIL_WINDOW } from "./mail-window";
import { olderRequestSchema } from "./schemas";
import { FIRST_DATE, LAST_DATE, OLDER_PAGE, olderStep, type OlderSource } from "./older-mail";

const source = (dates: number[]): OlderSource => ({
  newest: (before, limit) => dates.filter((date) => date < before).sort((a, b) => b - a).slice(0, limit),
});
const range = (from: number, count: number): number[] => Array.from({ length: count }, (_, index) => from + index);

describe("olderStep", () => {
  it("has nothing more when no folder is longer than its window", () => {
    expect(olderStep([source(range(1, MAIL_WINDOW))])).toEqual({ from: FIRST_DATE, to: LAST_DATE, horizon: FIRST_DATE, more: false });
  });

  it("starts where the busiest folder's window stops", () => {
    const busy = source(range(10_000, MAIL_WINDOW + 10));
    const quiet = source(range(1, 3));
    const first = olderStep([busy, quiet]);
    expect(first).toMatchObject({ horizon: 10_010, more: true });
  });

  it("walks back page by page without skipping or repeating", () => {
    const all = [...range(1, 2 * OLDER_PAGE), ...range(5_000, MAIL_WINDOW + 1)];
    const sources = [source(all)];
    let step = olderStep(sources);
    const read: number[] = [];
    const take = () => read.push(...all.filter((date) => date >= step.from && date < step.to));
    take();
    while (step.more) {
      step = olderStep(sources, step.horizon, true);
      take();
    }
    expect(read.sort((a, b) => a - b)).toEqual([...all].sort((a, b) => a - b));
  });

  it("accepts and answers a request for everything, as the Dashboard makes it", () => {
    expect(olderRequestSchema.parse({ folders: ["inbox"], reached: FIRST_DATE })).toMatchObject({ reached: FIRST_DATE });
    expect(olderStep([source(range(1, 1_000))], FIRST_DATE)).toEqual({ from: FIRST_DATE, to: LAST_DATE, horizon: FIRST_DATE, more: false });
  });

  it("reads down to what was reached again after a change", () => {
    const sources = [source(range(1, 1_000))];
    expect(olderStep(sources, 400)).toEqual({ from: 400, to: LAST_DATE, horizon: 400, more: true });
    expect(olderStep(sources, 1)).toMatchObject({ more: false });
  });
});
