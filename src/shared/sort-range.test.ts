import { describe, expect, it } from "vitest";

import { boundFor, reachesBack, widenedBound, type SortRange } from "./sort-range";

const last = (count: number): SortRange => ({ kind: "recent", count });
const march: SortRange = { kind: "since", since: new Date(2026, 2, 1).toISOString() };
const june: SortRange = { kind: "since", since: new Date(2026, 5, 1).toISOString() };

describe("sort ranges", () => {
  it("reaches past what the lists load only beyond the last 500, since a date, or for all mail", () => {
    expect(reachesBack(last(100))).toBe(false);
    expect(reachesBack(last(500))).toBe(false);
    expect(reachesBack(last(501))).toBe(true);
    expect(reachesBack(march)).toBe(true);
    expect(reachesBack({ kind: "all" })).toBe(true);
  });

  it("bounds newly listed mail only when less than the lists load was chosen", () => {
    expect(boundFor(last(100))).toEqual(last(100));
    expect(boundFor(march)).toEqual(march);
    expect(boundFor(last(500))).toBeNull();
    expect(boundFor({ kind: "all" })).toBeNull();
  });

  it("only ever loosens the bound when mail is sorted again", () => {
    expect(widenedBound(null, last(10))).toBeNull();
    expect(widenedBound(last(100), last(10))).toEqual(last(100));
    expect(widenedBound(last(100), last(300))).toEqual(last(300));
    expect(widenedBound(last(100), last(900))).toBeNull();
    expect(widenedBound(last(100), march)).toBeNull();
    expect(widenedBound(march, june)).toEqual(march);
    expect(widenedBound(june, march)).toEqual(march);
    expect(widenedBound(june, { kind: "all" })).toBeNull();
  });
});
