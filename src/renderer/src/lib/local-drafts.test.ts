import { describe, expect, it } from "vitest";

import type { SavedDraft } from "@shared/types";

import { draftIdOf, draftMessage, draftsForThread, draftThreads, initiallyExpanded, isLocalDraftId, isLocalDraftThread, localDraftMessageId, threadBehindDraft } from "./local-drafts";

const saved = (patch: Partial<SavedDraft> = {}): SavedDraft => ({
  id: "d1",
  savedAt: "2026-11-10T10:00:00.000Z",
  mode: "new",
  accountId: "acc",
  to: [{ name: "Ana", email: "ana@example.com" }],
  cc: [{ name: "", email: "bo@example.com" }],
  bcc: [],
  pendingText: { to: "", cc: "", bcc: "" },
  subject: "Lunch?",
  body: "Are you\n free   Friday?",
  ...patch,
});

describe("local drafts as list rows", () => {
  it("names a draft's message so it can be told apart from server mail", () => {
    const id = localDraftMessageId("d1");
    expect(isLocalDraftId(id)).toBe(true);
    expect(isLocalDraftId("acc|drafts|7")).toBe(false);
    expect(draftIdOf(id)).toBe("d1");
    expect(draftIdOf("acc|drafts|7")).toBeNull();
  });

  it("lists recipients, the subject and a one-line preview like any other draft row", () => {
    const message = draftMessage(saved(), { name: "", email: "me@example.com" });
    expect(message.folder).toBe("drafts");
    expect(message.to.map((c) => c.email)).toEqual(["ana@example.com", "bo@example.com"]);
    expect(message.subject).toBe("Lunch?");
    expect(message.snippet).toBe("Are you free Friday?");
    expect(message.unread).toBe(false);
    expect(draftMessage(saved({ subject: "  " }), message.from).subject).toBe("(no subject)");
    expect(draftMessage(saved({ attachments: [{ filename: "a", contentType: "x/y", contentBase64: "" }] }), message.from).hasAttachments).toBe(true);
  });

  it("makes one conversation per draft, newest first", () => {
    const owner = { name: "", email: "me@example.com" };
    const threads = draftThreads([
      draftMessage(saved({ id: "old", savedAt: "2026-11-01T10:00:00.000Z" }), owner),
      draftMessage(saved({ id: "new", savedAt: "2026-11-12T10:00:00.000Z" }), owner),
    ]);
    expect(threads.map((thread) => draftIdOf(thread.latest.id))).toEqual(["new", "old"]);
    expect(threads.every(isLocalDraftThread)).toBe(true);
  });
});

describe("drafts at the end of a conversation", () => {
  const reply = (id: string, nativeId: string, savedAt: string): SavedDraft =>
    saved({ id, savedAt, mode: "reply", inReplyTo: { messageId: `<${nativeId}>`, nativeId, references: [], mode: "reply" } });
  const owner = { name: "", email: "me@example.com" };
  const thread = draftThreads([
    { ...draftMessage(saved(), owner), id: "acc|inbox|1", threadId: "t" },
    { ...draftMessage(saved(), owner), id: "acc|inbox|2", threadId: "t" },
  ])[0];

  it("finds the drafts that answer a message of the conversation, oldest first", () => {
    const found = draftsForThread(
      [reply("late", "acc|inbox|2", "2026-11-12T10:00:00.000Z"), reply("other", "acc|inbox|9", "2026-11-11T10:00:00.000Z"), reply("early", "acc|inbox|1", "2026-11-11T10:00:00.000Z"), saved()],
      thread,
    );
    expect(found.map((draft) => draft.id)).toEqual(["early", "late"]);
  });
});

describe("what a conversation opens with", () => {
  const messages = [
    { id: "1", unread: false },
    { id: "2", unread: true },
    { id: "3", unread: false },
    { id: "4", unread: false },
  ];

  it("opens the newest message and anything unread", () => {
    expect([...initiallyExpanded(messages)]).toEqual(["2", "4"]);
  });

  it("opens the draft instead of the newest message when opened from Drafts", () => {
    expect([...initiallyExpanded(messages, "3")]).toEqual(["2", "3"]);
    // A draft written here is not one of the messages: its card is what opens.
    expect([...initiallyExpanded(messages, localDraftMessageId("d1"))]).toEqual(["2"]);
  });
});

describe("the thread a draft belongs to", () => {
  const at = (folder: "inbox" | "sent" | "drafts" | "archive", day: number) => ({ folder, date: `2026-11-${10 + day}T10:00:00.000Z` });

  it("is reached through its newest Inbox message, else its newest message", () => {
    expect(threadBehindDraft([at("inbox", 1), at("sent", 2), at("drafts", 3)])).toEqual(at("inbox", 1));
    expect(threadBehindDraft([at("sent", 2), at("archive", 1), at("drafts", 3)])).toEqual(at("sent", 2));
  });

  it("does not exist for a draft on its own", () => {
    expect(threadBehindDraft([at("drafts", 1)])).toBeUndefined();
  });
});
