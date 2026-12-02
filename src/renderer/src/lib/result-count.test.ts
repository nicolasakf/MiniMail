import { describe, expect, it } from "vitest";

import { resultCountText } from "./result-count";

describe("resultCountText", () => {
  it("counts the results, with the singular for one", () => {
    expect(resultCountText({ count: 12, capped: false })).toBe("12 results");
    expect(resultCountText({ count: 1, capped: false })).toBe("1 result");
  });

  it("says when nothing was found", () => {
    expect(resultCountText({ count: 0, capped: false })).toBe("No results");
  });

  it("groups thousands", () => {
    expect(resultCountText({ count: 1234, capped: false })).toBe("1,234 results");
  });

  it("says under parenthesis that the search was capped", () => {
    expect(resultCountText({ count: 1850, capped: true })).toBe("1,850 results (capped)");
  });
});
