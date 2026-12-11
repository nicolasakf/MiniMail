import { describe, expect, it } from "vitest";

import {
  hostOf,
  minimizeOthers,
  popIn,
  popOut,
  popOutAway,
  repliesIn,
  scrollToReveal,
  setMinimized,
  showExisting,
  type HostedCompose,
} from "./composer-host";

const item = (id: number, over: Partial<HostedCompose> = {}): HostedCompose => ({ id, minimized: false, inlineIn: null, ...over });

describe("hostOf", () => {
  it("is inline only while the conversation it replies in is the one on screen", () => {
    expect(hostOf(item(1, { inlineIn: 7 }), 7)).toBe("inline");
    expect(hostOf(item(1, { inlineIn: 7 }), 8)).toBe("floating");
    expect(hostOf(item(1, { inlineIn: 7 }), null)).toBe("floating");
  });

  it("floats when it never was inline, whatever is on screen", () => {
    expect(hostOf(item(1), 7)).toBe("floating");
    expect(hostOf(item(1), null)).toBe("floating");
  });

  it("is in the tray when minimized, even inside a conversation", () => {
    expect(hostOf(item(1, { minimized: true, inlineIn: 7 }), 7)).toBe("tray");
  });
});

describe("popOutAway (leaving the conversation)", () => {
  it("pops an inline composer out when its conversation is no longer shown, keeping everything else", () => {
    const before = [item(1, { inlineIn: 7 }), item(2, { minimized: true })];
    const after = popOutAway(before, null);
    expect(after).toEqual([item(1), item(2, { minimized: true })]);
    expect(after[0].id).toBe(1);
    expect(after[0].minimized).toBe(false);
  });

  it("pops out when another conversation takes the screen", () => {
    expect(popOutAway([item(1, { inlineIn: 7 })], 8)).toEqual([item(1)]);
  });

  it("changes nothing, and returns the same array, while the conversation is still shown", () => {
    const before = [item(1, { inlineIn: 7 }), item(2)];
    expect(popOutAway(before, 7)).toBe(before);
    expect(popOutAway([item(2)], null)).toEqual([item(2)]);
  });

  it("does not bring it back inline when the conversation returns", () => {
    const popped = popOutAway([item(1, { inlineIn: 7 })], null);
    expect(popOutAway(popped, 7)).toBe(popped);
    expect(hostOf(popped[0], 7)).toBe("floating");
  });

  it("pops out a composer sitting in the tray's conversation too (it keeps no claim)", () => {
    expect(popOutAway([item(1, { minimized: true, inlineIn: 7 })], null)).toEqual([item(1, { minimized: true })]);
  });
});

describe("popOut (Expand)", () => {
  it("moves just that composer to the floating one", () => {
    const before = [item(1, { inlineIn: 7 }), item(2, { inlineIn: 7, minimized: true })];
    expect(popOut(before, 1)).toEqual([item(1), item(2, { inlineIn: 7, minimized: true })]);
  });

  it("returns the same array when it was not inline", () => {
    const before = [item(1)];
    expect(popOut(before, 1)).toBe(before);
    expect(popOut(before, 9)).toBe(before);
  });
});

describe("setMinimized", () => {
  it("minimizing an inline composer sends it to the tray and out of the conversation", () => {
    expect(setMinimized([item(1, { inlineIn: 7 })], 1, true)).toEqual([item(1, { minimized: true })]);
  });

  it("restoring brings it back floating and minimizes the others, inline ones included", () => {
    const before = [item(1, { minimized: true }), item(2, { inlineIn: 7 })];
    expect(setMinimized(before, 1, false)).toEqual([item(1), item(2, { minimized: true })]);
  });
});

describe("minimizeOthers / showExisting", () => {
  it("a new composer minimizes every other one, and an inline one leaves its conversation", () => {
    expect(minimizeOthers([item(1, { inlineIn: 7 }), item(2)])).toEqual([item(1, { minimized: true }), item(2, { minimized: true })]);
    expect(minimizeOthers([item(1, { inlineIn: 7 }), item(2)], 2)).toEqual([item(1, { minimized: true }), item(2)]);
  });

  it("shows an open draft again in the slot asked for, without making a second composer", () => {
    const before = [item(1, { minimized: true }), item(2, { inlineIn: 7 })];
    expect(showExisting(before, 1, 7)).toEqual([item(1, { inlineIn: 7 }), item(2, { minimized: true })]);
    expect(showExisting(before, 1, null)).toEqual([item(1), item(2, { minimized: true })]);
    expect(showExisting(before, 1, 7)).toHaveLength(2);
  });
});

describe("scrollToReveal", () => {
  const view = { top: 100, bottom: 700 };

  it("leaves the scroll alone when the card is in view", () => {
    expect(scrollToReveal({ top: 200, bottom: 500 }, view, 40)).toBe(40);
  });

  it("scrolls down just enough to show the bottom of a card below the view", () => {
    expect(scrollToReveal({ top: 400, bottom: 900 }, view, 40)).toBe(40 + 900 - 700 + 16);
  });

  it("scrolls up to a card that starts above the view", () => {
    expect(scrollToReveal({ top: 50, bottom: 300 }, view, 200)).toBe(200 + 50 - 100 - 16);
  });

  it("shows the top of a card taller than the view", () => {
    expect(scrollToReveal({ top: 300, bottom: 1300 }, view, 0)).toBe(300 - 100 - 16);
  });

  it("never scrolls above the start", () => {
    expect(scrollToReveal({ top: 50, bottom: 1300 }, view, 0)).toBe(0);
  });
});

describe("popIn (move into the conversation on screen)", () => {
  it("puts a floating composer in the slot, leaving the others alone", () => {
    const before = [item(1), item(2, { minimized: true })];
    expect(popIn(before, 1, 9)).toEqual([item(1, { inlineIn: 9 }), item(2, { minimized: true })]);
  });
  it("changes nothing for one already there or minimized", () => {
    const before = [item(1, { inlineIn: 9 }), item(2, { minimized: true })];
    expect(popIn(before, 1, 9)).toBe(before);
    expect(popIn(before, 2, 9)).toBe(before);
  });
  it("then pops out again like any other", () => {
    expect(popOut(popIn([item(1)], 1, 9), 1)).toEqual([item(1)]);
  });
});

describe("repliesIn", () => {
  it("is true when the message replied to is one of the conversation's", () => {
    expect(repliesIn("a|inbox|1", ["a|inbox|2", "a|inbox|1"])).toBe(true);
    expect(repliesIn("a|inbox|3", ["a|inbox|2"])).toBe(false);
  });
  it("is false for a new message", () => {
    expect(repliesIn(undefined, ["a|inbox|1"])).toBe(false);
  });
});
