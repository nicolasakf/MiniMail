import { describe, expect, it } from "vitest";

import type { MailFolder, MessageSummary } from "@shared/types";

import { keepUnchanged } from "./merge";
import { leftTheList, mapRows, withAdded, withApplied, withoutListed } from "./stored-rows";

const row = (id: string, extra: Partial<MessageSummary> = {}): MessageSummary => ({
  id,
  accountId: "a",
  folder: "inbox",
  threadId: id,
  from: { name: "Ann", email: "ann@example.com" },
  to: [],
  subject: id,
  snippet: "",
  date: "2020-01-01T00:00:00.000Z",
  unread: false,
  pinned: false,
  answered: false,
  hasAttachments: false,
  categoryId: null,
  signal: "person",
  unlisted: true,
  ...extra,
});

const FOLDERS: readonly MailFolder[] = ["inbox"];

describe("following what the lists hold", () => {
  it("tells which messages left, but not when the view was emptied to switch", () => {
    expect(leftTheList(new Set(["1", "2"]), new Set(["2", "3"]))).toEqual(["1"]);
    expect(leftTheList(new Set(["1"]), new Set())).toEqual([]);
    expect(leftTheList(null, new Set(["1"]))).toEqual([]);
  });

  it("takes in what is stored and no list holds, in the view's folders", () => {
    const held = [row("1")];
    const found = [row("2"), row("1"), row("3", { folder: "trash" }), row("4", { unlisted: undefined }), row("5")];
    expect(withAdded(held, found, FOLDERS, new Set(["5"])).map((kept) => kept.id)).toEqual(["1", "2"]);
    expect(withAdded(held, [row("1")], FOLDERS, new Set())).toBe(held);
  });

  it("gives up the rows a list holds now", () => {
    const held = [row("1"), row("2")];
    expect(withoutListed(held, new Set(["2"])).map((kept) => kept.id)).toEqual(["1"]);
    expect(withoutListed(held, new Set(["9"]))).toBe(held);
  });
});

describe("a command on a message no list holds", () => {
  it("changes it, drops it, and keeps one moved out of view so an undo finds it", () => {
    const held = [row("1", { unread: true })];
    expect(withApplied(held, held[0]!, row("1"), FOLDERS)[0]).toMatchObject({ unread: false, unlisted: true });
    expect(withApplied(held, held[0]!, null, FOLDERS)).toEqual([]);

    const moved = withApplied(held, held[0]!, row("t1", { folder: "trash" }), FOLDERS);
    expect(moved.map((kept) => kept.id)).toEqual(["t1"]);
    expect(withApplied(moved, moved[0]!, row("1b"), FOLDERS).map((kept) => kept.id)).toEqual(["1b"]);
  });

  it("changes nothing when applied twice, and adds one that came into view", () => {
    const once = withApplied([], row("old", { folder: "trash" }), row("new"), FOLDERS);
    expect(once.map((kept) => kept.id)).toEqual(["new"]);
    expect(withApplied(once, row("old", { folder: "trash" }), row("new"), FOLDERS)).toBe(once);
  });
});

describe("keeping what did not change", () => {
  it("answers with the rows on screen when the new ones say the same", () => {
    const current = [row("1"), row("2")];
    expect(keepUnchanged([row("1"), row("2")], current)).toBe(current);
    expect(keepUnchanged([row("1"), row("2", { unread: true })], current)).not.toBe(current);
    expect(keepUnchanged([row("1")], current)).not.toBe(current);
  });

  it("keeps the array through a change that touches no row", () => {
    const held = [row("1")];
    expect(mapRows(held, (kept) => kept)).toBe(held);
    expect(mapRows(held, (kept) => ({ ...kept }))).not.toBe(held);
  });
});
