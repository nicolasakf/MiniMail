/**
 * Paging back through the stored mail. A list holds the newest `MAIL_WINDOW` messages of each folder;
 * older ones are read from this computer as the person scrolls. The accounts and folders a list mixes
 * reach back to different dates, so the list is only shown down to one date (the horizon), which moves
 * back a page at a time: nothing then appears above what has already been scrolled past.
 */
import { MAIL_WINDOW } from "./mail-window";

/** How many older messages one step back reads, about. Nothing is left out: the next step reads on. */
export const OLDER_PAGE = 500;

export const FIRST_DATE = Number.MIN_SAFE_INTEGER;
export const LAST_DATE = Number.MAX_SAFE_INTEGER;

/** One folder of one account. */
export interface OlderSource {
  /** The dates of its newest `limit` messages from before `before` (exclusive), newest first. */
  newest(before: number, limit: number): number[];
}

export interface OlderStep {
  /** The messages to read: `from <= date < to`. */
  from: number;
  to: number;
  /** The list is complete down to this date. */
  horizon: number;
  /** Whether older messages remain. */
  more: boolean;
}

/**
 * What to read next. Without `reached` this is the first look; with `extend`, one page further back
 * than `reached`; without it, everything down to `reached` again (the stored mail changed).
 */
export function olderStep(sources: readonly OlderSource[], reached?: number, extend = false): OlderStep {
  if (reached === undefined) {
    // The latest date at which some folder's window stops while the folder goes on.
    let horizon: number | null = null;
    for (const source of sources) {
      const dates = source.newest(LAST_DATE, MAIL_WINDOW + 1);
      if (dates.length <= MAIL_WINDOW) continue;
      const floor = dates[MAIL_WINDOW - 1]!;
      if (horizon === null || floor > horizon) horizon = floor;
    }
    return horizon === null
      ? { from: FIRST_DATE, to: LAST_DATE, horizon: FIRST_DATE, more: false }
      : { from: horizon, to: LAST_DATE, horizon, more: true };
  }
  if (!extend) {
    return { from: reached, to: LAST_DATE, horizon: reached, more: sources.some((source) => source.newest(reached, 1).length > 0) };
  }
  const dates = sources.flatMap((source) => source.newest(reached, OLDER_PAGE + 1)).sort((a, b) => b - a);
  if (dates.length <= OLDER_PAGE) return { from: FIRST_DATE, to: reached, horizon: FIRST_DATE, more: false };
  const horizon = dates[OLDER_PAGE - 1]!;
  return { from: horizon, to: reached, horizon, more: true };
}
