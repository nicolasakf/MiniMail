import { describe, expect, it } from "vitest";

import { BACK_SECTION, buildFlatList, buildFocusedList, PINNED_SECTION, SNOOZED_SECTION } from "@shared/focus-list";
import { listedAt, snoozeKey, type Snooze } from "@shared/snooze";
import { groupThreads, type Thread } from "@shared/threads";
import type { MessageSummary } from "@shared/types";

import { layOutSnoozed, snoozedThreads, withSnoozeSections } from "./snooze-list";

const NOW = new Date(2026, 10, 18, 12);
const at = (day: number, hour = 9): string => new Date(2026, 10, day, hour).toISOString();

const row = (threadId: string, date: string, extra: Partial<MessageSummary> = {}): MessageSummary =>
  ({
    id: `a:${extra.folder ?? "inbox"}:${threadId}:${date}`,
    accountId: "a",
    folder: "inbox",
    threadId,
    from: { name: "Ann", email: "ann@example.com" },
    to: [{ name: "Me", email: "me@example.com" }],
    subject: threadId,
    snippet: "",
    date,
    unread: false,
    pinned: false,
    hasAttachments: false,
    categoryId: null,
    ...extra,
  }) as MessageSummary;

const snooze = (threadId: string, until: string, state: "waiting" | "back" | "seen"): Snooze => ({
  accountId: "a",
  threadId,
  at: 0,
  until: Date.parse(until),
  newest: 0,
  awaiting: false,
  firedAt: state === "waiting" ? null : Date.parse(until),
  seenAt: state === "seen" ? Date.parse(until) + 1 : null,
});
const byKey = (...list: Snooze[]) => new Map(list.map((entry) => [snoozeKey(entry), entry]));
const ids = (threads: readonly Thread[]) => threads.map((thread) => thread.latest.threadId);
const everything = { shown: () => true, keep: () => true };

const inbox = groupThreads([row("new", at(18)), row("mid", at(10)), row("old", at(2)), row("older", at(1))]);

describe("the Inbox list with snoozed conversations", () => {
  it("takes out what waits and what came back", () => {
    const layout = layOutSnoozed(inbox, [], byKey(snooze("mid", at(20), "waiting"), snooze("old", at(18), "back")), everything);
    expect(ids(layout.listed)).toEqual(["new", "older"]);
    expect(ids(layout.waiting)).toEqual(["mid"]);
    expect(ids(layout.back)).toEqual(["old"]);
  });

  it("lists one that was looked at by its reminder's date", () => {
    const snoozes = byKey(snooze("old", at(18, 8), "seen"));
    const { listed } = layOutSnoozed(inbox, [], snoozes, everything);
    expect(ids(listed)).toEqual(["new", "old", "mid", "older"]);
    const items = buildFlatList(listed, NOW, { dateOf: (thread) => listedAt(thread, snoozes.get(thread.id)) });
    const today = items.slice(0, items.findIndex((item, index) => index > 0 && item.type === "section"));
    expect(today.map((item) => item.key)).toEqual(["section:today", "a:new", "a:old"]);
    expect(today[2]).toMatchObject({ at: at(18, 8) });
    expect(today[1]).not.toHaveProperty("at");
  });

  it("brings what the list does not hold, such as sent mail nobody answered", () => {
    const stored = snoozedThreads([row("asked", at(3), { folder: "sent", from: { name: "Me", email: "me@example.com" } })]);
    const back = layOutSnoozed(inbox, stored, byKey(snooze("asked", at(18), "back")), everything);
    expect(ids(back.back)).toEqual(["asked"]);
    // Once looked at it is only in Sent again.
    const seen = layOutSnoozed(inbox, stored, byKey(snooze("asked", at(18), "seen")), { shown: (folder) => folder === "inbox", keep: () => true });
    expect(ids(seen.listed)).not.toContain("asked");
  });

  it("orders reminders by the latest and what waits by the next", () => {
    const snoozes = byKey(snooze("new", at(17), "back"), snooze("mid", at(18), "back"), snooze("old", at(25), "waiting"), snooze("older", at(20), "waiting"));
    const layout = layOutSnoozed(inbox, [], snoozes, everything);
    expect(ids(layout.back)).toEqual(["mid", "new"]);
    expect(ids(layout.waiting)).toEqual(["older", "old"]);
  });

  it("never hides a reminder behind the unread filter", () => {
    const layout = layOutSnoozed(inbox, [], byKey(snooze("mid", at(18), "back")), { shown: () => true, keep: (thread) => thread.unread });
    expect(ids(layout.back)).toEqual(["mid"]);
    expect(layout.listed).toEqual([]);
  });

  it("keeps the person's own replies out of a received conversation, as the Inbox list does", () => {
    const [thread] = snoozedThreads([row("talk", at(3)), row("talk", at(4), { folder: "sent", from: { name: "Me", email: "me@example.com" } })]);
    expect(thread!.messages).toHaveLength(1);
    expect(thread!.latest.folder).toBe("inbox");
  });
});

describe("the two headings", () => {
  const threads = groupThreads([row("new", at(18)), row("kept", at(10), { pinned: true }), row("letter", at(9), { categoryId: "news" })]);
  const categories = [{ id: "news", name: "News", description: "", hue: 1 }] as unknown as Parameters<typeof buildFocusedList>[1]["categories"];
  const items = buildFocusedList(threads, { now: NOW, categories });
  const snoozes = byKey(snooze("mid", at(20), "waiting"), snooze("old", at(18), "back"));
  const layout = layOutSnoozed(inbox, [], snoozes, everything);

  it("puts Back from snooze above the categories and Snoozed after Pinned", () => {
    const keys = withSnoozeSections(items, layout, snoozes, false).map((item) => item.key);
    expect(keys).toEqual([BACK_SECTION, "a:old", "group:news", PINNED_SECTION, "a:kept", SNOOZED_SECTION, "section:today", "a:new"]);
  });

  it("lists what waits only while the heading is open", () => {
    const open = withSnoozeSections(items, layout, snoozes, true).map((item) => item.key);
    expect(open.slice(open.indexOf(SNOOZED_SECTION))).toEqual([SNOOZED_SECTION, "a:mid", "section:today", "a:new"]);
  });

  it("shows neither when nothing is snoozed", () => {
    expect(withSnoozeSections(items, { back: [], waiting: [] }, new Map(), true)).toEqual(items);
  });
});
