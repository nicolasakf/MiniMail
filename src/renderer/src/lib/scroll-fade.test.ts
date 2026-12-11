import { describe, expect, it } from "vitest";

import { drawsOuterShadow, fadeEdges, fadeToken, type ScrollMetrics } from "./scroll-fade";

const tall: ScrollMetrics = {
  scrollTop: 0,
  scrollLeft: 0,
  scrollHeight: 1000,
  scrollWidth: 300,
  clientHeight: 300,
  clientWidth: 300,
  scrollsY: true,
  scrollsX: false,
};

describe("fadeEdges", () => {
  it("fades only the bottom at the top, only the top at the bottom, both in between", () => {
    expect(fadeEdges(tall)).toEqual({ top: false, bottom: true, left: false, right: false });
    expect(fadeEdges({ ...tall, scrollTop: 300 })).toEqual({ top: true, bottom: true, left: false, right: false });
    expect(fadeEdges({ ...tall, scrollTop: 700 })).toEqual({ top: true, bottom: false, left: false, right: false });
  });

  it("treats a sub-pixel difference as the end", () => {
    expect(fadeEdges({ ...tall, scrollTop: 699.5 })?.bottom).toBe(false);
    expect(fadeEdges({ ...tall, scrollTop: 0.5 })?.top).toBe(false);
  });

  it("is null when nothing scrolls", () => {
    expect(fadeEdges({ ...tall, scrollHeight: 300 })).toBeNull();
    expect(fadeEdges({ ...tall, scrollHeight: 300.5 })).toBeNull();
  });

  it("ignores content that spills out of a part that does not scroll that way", () => {
    const spill = { ...tall, scrollHeight: 300, scrollWidth: 900, scrollsX: false };
    expect(fadeEdges(spill)).toBeNull();
    expect(fadeEdges({ ...tall, scrollsY: false })).toBeNull();
  });

  it("fades the sides of a horizontal scroller", () => {
    const row: ScrollMetrics = { ...tall, scrollHeight: 300, scrollsY: false, scrollsX: true, scrollWidth: 900 };
    expect(fadeEdges(row)).toEqual({ top: false, bottom: false, left: false, right: true });
    expect(fadeEdges({ ...row, scrollLeft: 200 })).toEqual({ top: false, bottom: false, left: true, right: true });
    expect(fadeEdges({ ...row, scrollLeft: 600 })).toEqual({ top: false, bottom: false, left: true, right: false });
  });
});

describe("fadeToken", () => {
  it("lists the faded edges, empty for a scroller at both ends, null for none", () => {
    expect(fadeToken({ top: true, bottom: true, left: false, right: true })).toBe("t b r");
    expect(fadeToken({ top: false, bottom: false, left: false, right: false })).toBe("");
    expect(fadeToken(null)).toBeNull();
  });
});

describe("a plate that scrolls keeps its shadow", () => {
  it("does not fade a part that draws an outer shadow", () => {
    expect(fadeEdges({ ...tall, outerShadow: true })).toBeNull();
    expect(fadeEdges({ ...tall, outerShadow: false })).not.toBeNull();
  });

  it("reads the shadow layers of a computed box-shadow", () => {
    expect(drawsOuterShadow("none")).toBe(false);
    expect(drawsOuterShadow("")).toBe(false);
    expect(drawsOuterShadow("rgba(0, 0, 0, 0.2) 0px 16px 36px 0px")).toBe(true);
    // Only inset layers (a well, a pressed key) are drawn inside the box, so the mask does not touch them.
    expect(drawsOuterShadow("rgba(0, 0, 0, 0.2) 1px 1px 2px 0px inset, rgba(255, 255, 255, 0.5) -1px -1px 0px 0px inset")).toBe(false);
    // One outer layer among inset ones is enough.
    expect(drawsOuterShadow("rgba(0, 0, 0, 0.3) 2px 2px 3px 0px, rgba(255, 255, 255, 0.9) 1px 1px 0px 0px inset")).toBe(true);
  });
});
