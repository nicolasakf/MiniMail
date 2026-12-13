import { describe, expect, it } from "vitest";
import { backStep, canReturnTo, type MailLocation } from "./mail-navigation";

const root: MailLocation = { drill: null, group: null, threadId: null, full: false, query: "" };
const list: MailLocation = {
  ...root,
  drill: { title: "All", subtitle: "", range: "30d", filter: { kind: "all" } },
};
const group = { ...list, group: "invitations" };
const reader = { ...group, threadId: "message", full: true };

describe("mail navigation", () => {
  it("retraces a nested Dashboard list, category and full-screen conversation", () => {
    expect([reader, group, list, root].map(backStep)).toEqual(["thread", "group", "drill", null]);
    expect(canReturnTo(root, list)).toBe(true);
    expect(canReturnTo(list, group)).toBe(true);
    expect(canReturnTo(group, reader)).toBe(true);
    expect(canReturnTo(root, reader)).toBe(false);
  });

  it("closes a category or Dashboard list with its pane, and a standalone pane on its own", () => {
    const pane = { ...root, threadId: "message" };
    expect(backStep(pane)).toBe("thread");
    expect(canReturnTo(root, pane)).toBe(true);
    expect(canReturnTo(root, { ...list, threadId: "message" })).toBe(true);
    expect(canReturnTo(list, { ...group, threadId: "message" })).toBe(true);
  });

  it("drops forward navigation after choosing a different conversation, group, search or chart", () => {
    expect(canReturnTo({ ...group, threadId: "other" }, reader)).toBe(false);
    expect(canReturnTo({ ...group, group: "receipts" }, reader)).toBe(false);
    expect(canReturnTo({ ...group, query: "new" }, reader)).toBe(false);
    expect(canReturnTo({ ...group, drill: null }, reader)).toBe(false);
    expect(canReturnTo(root, { ...list, query: "old search" })).toBe(true);
  });
});
