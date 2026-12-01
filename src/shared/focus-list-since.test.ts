import { describe, expect, it } from "vitest";

import { buildFlatList, buildFocusedList } from "./focus-list";
import type { Thread } from "./threads";

const NOW = new Date("2026-11-16T12:00:00.000Z");

const thread = (id: string, date: string, extra: Partial<Thread> = {}): Thread => {
  const latest = { id, date, from: { name: "Ann", email: "ann@example.com" } } as Thread["latest"];
  return { id, accountId: "a", messages: [latest], latest, count: 1, unread: false, pinned: false, answered: false, hasAttachments: false, categoryId: null, ...extra };
};

describe("a list with older mail still to read", () => {
  const threads = [
    thread("new", "2026-11-16T10:00:00.000Z"),
    thread("old", "2020-01-01T10:00:00.000Z"),
    thread("old-pinned", "2020-01-01T09:00:00.000Z", { pinned: true }),
    thread("old-filed", "2020-01-01T08:00:00.000Z", { categoryId: "news" }),
  ];
  const since = Date.parse("2026-01-01T00:00:00.000Z");

  it("leaves out the conversations before the date reached", () => {
    const keys = buildFlatList(threads, NOW, { since }).map((item) => item.key);
    expect(keys).toContain("new");
    expect(keys).not.toContain("old");
  });

  it("still counts them in their category and keeps pinned ones", () => {
    const categories = [{ id: "news", name: "News", description: "", hue: 1 }] as unknown as Parameters<typeof buildFocusedList>[1]["categories"];
    const items = buildFocusedList(threads, { now: NOW, categories, since });
    expect(items.find((item) => item.type === "group")).toMatchObject({ count: 1 });
    expect(items.map((item) => item.key)).toContain("old-pinned");
    expect(items.map((item) => item.key)).not.toContain("old");
  });
});
