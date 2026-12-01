/** How far back a sort of the mail goes, as chosen in the setup guide and in "Sort mail again". */
import { MAIL_WINDOW } from "./mail-window";
import type { SortFolder } from "./types";

export type SortRange =
  /** The newest `count` messages of each folder of each account. */
  | { kind: "recent"; count: number }
  /** Every message from this moment (an ISO date) on. */
  | { kind: "since"; since: string }
  | { kind: "all" };

/** How many of each folder's newest messages are sorted unless the person chooses otherwise. */
export const DEFAULT_SORT_COUNT = MAIL_WINDOW;
export const DEFAULT_RANGE: SortRange = { kind: "recent", count: DEFAULT_SORT_COUNT };

/** A sort asked for and not finished: saved, so it carries on after MiniMail is closed. */
export interface SortJob {
  range: SortRange;
  folders: SortFolder[];
  /** The accounts there were when it was asked for: one added later is sorted like new mail only. */
  accounts: string[];
  /** Answers from before this moment (epoch ms) are replaced ("Sort mail again"); null keeps every answer. */
  redoBefore: number | null;
}

/** The moment (epoch ms) a range starts at; 0 when it has no date. */
export function rangeStart(range: SortRange): number {
  return range.kind === "since" ? Date.parse(range.since) : 0;
}

/** It can reach past the mail the lists load, so it may have to wait for older mail to download. */
export function reachesBack(range: SortRange): boolean {
  return range.kind !== "recent" || range.count > MAIL_WINDOW;
}

/**
 * The bound on sorting newly listed mail that a first choice of `range` sets: null when the range
 * covers everything the lists load.
 */
export function boundFor(range: SortRange): SortRange | null {
  if (range.kind === "all") return null;
  if (range.kind === "recent" && range.count >= MAIL_WINDOW) return null;
  return range;
}

/**
 * The bound after "Sort mail again" asked for `range`. It only ever loosens: sorting a short stretch
 * again does not stop other mail being sorted.
 */
export function widenedBound(bound: SortRange | null, range: SortRange): SortRange | null {
  if (bound === null) return null;
  if (bound.kind === "recent" && range.kind === "recent") return boundFor({ kind: "recent", count: Math.max(bound.count, range.count) });
  if (bound.kind === "since" && range.kind === "since") return rangeStart(range) < rangeStart(bound) ? range : bound;
  return null;
}
