import { describe, expect, it } from "vitest";

import { DEFAULT_SHORTCUTS, resolveShortcuts } from "@shared/shortcuts";
import type { MailFolder } from "@shared/types";

import { actionsForThread, rowHoverActions } from "./row-actions";

const thread = { pinned: false, unread: false, latest: { id: "acc|drafts|1" } } as Parameters<typeof actionsForThread>[1];
const localDraft = { pinned: false, unread: false, latest: { id: "local-draft:d1" } } as Parameters<typeof actionsForThread>[1];
const names = (folder: MailFolder) => actionsForThread(folder, thread, DEFAULT_SHORTCUTS).map((entry) => entry.action);

describe("actionsForThread", () => {
  it("offers the same actions in every folder, minus the move to where it already is", () => {
    expect(names("inbox")).toEqual(["pin", "markUnread", "archive", "trash", "spam"]);
    expect(names("archive")).toEqual(["pin", "markUnread", "unarchive", "trash", "spam"]);
    expect(names("trash")).toEqual(["pin", "markUnread", "unarchive", "archive", "spam", "deleteForever"]);
    expect(names("spam")).toEqual(["pin", "markUnread", "unarchive", "archive", "trash", "deleteForever"]);
  });

  it("treats the Pinned view as the Inbox", () => {
    expect(names("pinned")).toEqual(names("inbox"));
  });

  it("lets Sent and Drafts mail be archived and trashed", () => {
    expect(names("sent")).toEqual(["pin", "markUnread", "archive", "trash"]);
  });

  it("matches the row's hover buttons", () => {
    for (const folder of ["inbox", "archive", "trash", "spam"] as const) {
      const hover = rowHoverActions(folder, thread, DEFAULT_SHORTCUTS).map((entry) => entry.action);
      expect(hover).toEqual(names(folder).filter((a) => a !== "markUnread" && a !== "deleteForever"));
    }
  });

  it("gives every draft, on the server or only here, just Pin and Delete", () => {
    const pinned = { ...thread, pinned: true } as typeof thread;
    for (const draft of [thread, localDraft]) {
      expect(actionsForThread("drafts", draft, DEFAULT_SHORTCUTS).map((entry) => entry.action)).toEqual(["pin", "trash"]);
      expect(rowHoverActions("drafts", draft, DEFAULT_SHORTCUTS).map((entry) => entry.action)).toEqual(["pin", "trash"]);
    }
    expect(actionsForThread("drafts", pinned, DEFAULT_SHORTCUTS).map((entry) => entry.action)).toEqual(["unpin", "trash"]);
    expect(actionsForThread("drafts", thread, DEFAULT_SHORTCUTS)[1]).toMatchObject({ label: "Delete draft" });
  });

  it("hints at the shortcut each action has now, and at none when it has none", () => {
    const hints = (shortcuts: typeof DEFAULT_SHORTCUTS) =>
      Object.fromEntries(actionsForThread("inbox", thread, shortcuts).map((entry) => [entry.action, entry.hint]));
    expect(hints(DEFAULT_SHORTCUTS)).toEqual({ pin: "P", markUnread: "U", archive: "A", trash: "D D", spam: "S S" });
    expect(hints(resolveShortcuts({ archive: { key: "y" }, spam: null }))).toMatchObject({ archive: "Y", spam: undefined });
  });
});
