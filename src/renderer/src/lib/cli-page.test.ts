import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_NOTIFICATION_SETTINGS, type NotificationSettings } from "@shared/notifications";
import type { Account, MailAction, MessageDetail, MessageSummary, SavedDraft } from "@shared/types";

// The lists are saved through the main process; this stands in for it and keeps what was saved.
const saved = new Map<string, unknown>();
const threadsApi = vi.hoisted(() => ({ merge: vi.fn(), split: vi.fn(), revert: vi.fn() }));
const snoozeApi = vi.hoisted(() => ({ list: vi.fn(async () => []), set: vi.fn(), clear: vi.fn(), revert: vi.fn(async () => undefined) }));
vi.stubGlobal("window", {
  addEventListener: () => undefined,
  minimail: {
    prefs: { set: async (patch: Record<string, unknown>) => void Object.entries(patch).forEach(([key, value]) => saved.set(key, value)) },
    threads: threadsApi,
    snooze: snoozeApi,
  },
});

function mail(id: string, email = "anna@example.com"): MessageSummary {
  return {
    id: `a|inbox|${id}`,
    accountId: "a",
    folder: "inbox",
    threadId: `t${id}`,
    from: { name: "", email },
    to: [],
    subject: `Subject ${id}`,
    snippet: "",
    date: "2026-11-20T10:00:00.000Z",
    unread: true,
    pinned: false,
    answered: false,
    hasAttachments: false,
    signal: "person",
    categoryId: null,
  };
}

type ListRequest = Extract<import("@shared/cli-page").PageRequest, { kind: "list" }>;
const listRequest = (list: ListRequest["list"], over: Partial<ListRequest> = {}): ListRequest => ({
  kind: "list",
  list,
  entry: "senders",
  values: ["anna@example.com"],
  on: true,
  accountIds: ["a"],
  trash: [],
  ...over,
});

let page: typeof import("./cli-page");
let undo: typeof import("./undo-stack");
let events: typeof import("./events");
let blocklist: typeof import("./blocklist");
let priority: typeof import("./priority");
let recorded: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  page = await import("./cli-page");
  undo = await import("./undo-stack");
  events = await import("./events");
  blocklist = await import("./blocklist");
  priority = await import("./priority");
});

const aiPatches: import("@shared/ai-request").AiRequestPatch[] = [];
let notify: NotificationSettings | null;
let stored: SavedDraft[] = [];
let draftSerial = 0;
let decision: "reject" | "once" | "always" = "once";
let unsubscribed: (count: number) => import("@shared/cli-page").UnsubscribeOutcome = (count) => ({ done: count, manual: [], failed: [], skipped: 0, alreadyDone: 0 });
const performed: { action: MailAction; ids: string[] }[] = [];
let batchSerial = 0;
const linksChanged = vi.fn();
let count = 1;
let settle: "applied" | "failed" | "undone" | "timeout" = "applied";
const settleWaits: number[] = [];

/** What `signedBody` answers; no account has a default signature unless a test says so. */
let signed: import("./cli-page").PageDeps["signedBody"] = async () => null;

function deps(): import("./cli-page").PageDeps {
  return {
    perform: (action, ids) => {
      performed.push({ action, ids });
      // Like the real thing, a move pushes its own undo entry (inside a group it is folded into the group's).
      const ref = `undo-mail-test-${++batchSerial}`;
      undo.undoStack.push({ ref, label: `move (${ids.length})`, logged: true, run: () => undefined });
      return { batch: batchSerial, count, ref: count > 0 ? ref : undefined };
    },
    settle: async (_batch, timeoutMs) => {
      settleWaits.push(timeoutMs);
      return settle;
    },
    assignCategory: async (keys, categoryId) => (keys.length > 0 && categoryId !== "fail" ? "undo-category-test" : undefined),
    saveCategories: vi.fn(async () => undefined),
    notifySettings: () => notify,
    updateNotify: async (change) => {
      notify = change(notify!);
    },
    applyAiRequest: async (patch) => {
      aiPatches.push(patch);
      // Nothing was set before, so taking a change back removes what it named.
      return Object.fromEntries(Object.entries(patch).map(([entry, fields]) => [entry, fields && Object.fromEntries(Object.keys(fields).map((key) => [key, null]))]));
    },
    links: {
      notifySettings: () => notify,
      updateNotify: async (change) => {
        notify = change(notify!);
      },
      changed: () => void linksChanged(),
    },
    ask: async () => decision,
    withdraw: vi.fn(),
    unsubscribe: async (rows) => unsubscribed(rows.length),
    accounts: () => [{ id: "a", provider: "imap", email: "me@example.com", displayName: "Me" } as unknown as Account],
    signedBody: async (...args) => signed(...args),
    // Stands in for the formatted editor, which needs a page to read HTML.
    draftText: {
      normalize: (html) => html,
      plain: (html) => html.replace(/<\/p>/g, "\n").replace(/<[^>]+>/g, "").replace(/\n$/, ""),
    },
    attachmentContent: async (_messageId, id) => ({ filename: "a.pdf", contentType: "application/pdf", contentBase64: btoa(id) }),
    drafts: {
      list: () => stored,
      save: async (draft) => {
        stored = [draft, ...stored.filter((candidate) => candidate.id !== draft.id)];
      },
      remove: async (id) => {
        stored = stored.filter((candidate) => candidate.id !== id);
      },
      restore: async (id, versionId) => {
        const previous = stored.find((candidate) => candidate.id === id)!;
        const draft = { ...previous, subject: `Version ${versionId}`, savedAt: new Date().toISOString() };
        stored = [draft, ...stored.filter((candidate) => candidate.id !== id)];
        return { previous, draft };
      },
      trashServer: vi.fn(async () => undefined),
      newId: () => `draft-${++draftSerial}`,
    },
  };
}

beforeEach(() => {
  undo.undoStack.clear();
  performed.length = 0;
  settleWaits.length = 0;
  count = 1;
  settle = "applied";
  notify = structuredClone(DEFAULT_NOTIFICATION_SETTINGS);
  stored = [];
  draftSerial = 0;
  decision = "once";
  unsubscribed = (count) => ({ done: count, manual: [], failed: [], skipped: 0, alreadyDone: 0 });
  saved.clear();
  threadsApi.merge.mockReset();
  threadsApi.split.mockReset();
  threadsApi.revert.mockReset();
  linksChanged.mockReset();
  recorded?.mockRestore();
  recorded = vi.spyOn(events, "recordAction").mockImplementation(() => undefined);
  blocklist.setBlocked("senders", ["anna@example.com", "bob@example.com"], false);
  blocklist.setBlocked("domains", ["spam.test"], false);
});

describe("mail commands", () => {
  it("attributes extension changes to the right tab and keeps the message Undo", async () => {
    const actions = deps();
    const perform = vi.spyOn(actions, "perform");
    const rows = [mail("1")];
    const reply = await page.handlePageRequest({ kind: "mail", action: "pin", rows, extension: "Travel" }, actions);
    expect(perform).toHaveBeenCalledWith("pin", [rows[0].id], rows, { via: "extension Travel" });
    expect(reply.ref).toBeTruthy();
    expect(undo.undoStack.undo(reply.ref!)).toBeTruthy();
  });

  it("run the move through the page's own function, as the CLI, and report how it ended", async () => {
    const rows = [mail("1"), mail("2")];
    const result = await page.handlePageRequest({ kind: "mail", action: "archive", rows }, deps());
    expect(performed).toEqual([{ action: "archive", ids: ["a|inbox|1", "a|inbox|2"] }]);
    expect(result).toMatchObject({ outcome: "applied", count: 1, ref: expect.stringContaining("undo-mail") });
  });

  it("say nothing changed when every message was already there", async () => {
    count = 0;
    expect(await page.handlePageRequest({ kind: "mail", action: "archive", rows: [mail("1")] }, deps())).toEqual({ outcome: "nothing", count: 0 });
  });

  it("pass on a server that refused", async () => {
    settle = "failed";
    expect(await page.handlePageRequest({ kind: "mail", action: "trash", rows: [mail("1")] }, deps())).toMatchObject({ outcome: "failed" });
  });
});

describe("a large change", () => {
  it("waits as long as the request says for the server to take every message, and 20 seconds otherwise", async () => {
    const rows = [mail("1"), mail("2")];
    await page.handlePageRequest({ kind: "mail", action: "archive", rows }, deps());
    await page.handlePageRequest({ kind: "mail", action: "archive", rows, settleMs: 86_400_000 }, deps());
    expect(settleWaits).toEqual([20_000, 86_400_000]);
  });
});

describe("settings", () => {
  const edit = (patch: import("@shared/cli-settings").SettingsPatch) => ({ kind: "settings" as const, patch });

  it("sets a category filter per account, resets inheritance and undoes just the fields it changed", async () => {
    notify!.accounts.a = { sound: true, mutedSenders: ["anna@example.com"] };
    const categories = { mode: "only" as const, ids: ["news"] };
    const result = await page.handlePageRequest(edit({ notifications: { accounts: { a: { categories, sound: null } } } }), deps());
    expect(result.count).toBe(2);
    expect(notify!.accounts.a).toEqual({ categories, mutedSenders: ["anna@example.com"] });
    notify!.accounts.a!.folders = ["archive"];
    undo.undoStack.undo(result.ref!);
    expect(notify!.accounts.a).toEqual({ sound: true, folders: ["archive"], mutedSenders: ["anna@example.com"] });
  });

  it("sends the AI request fields to be saved, and one Undo sends the change that takes them back", async () => {
    aiPatches.length = 0;
    const result = await page.handlePageRequest(edit({ aiRequest: { completion: { seed: 3 } } }), deps());
    expect(result).toMatchObject({ outcome: "applied", count: 1 });
    undo.undoStack.undo(result.ref!);
    await vi.waitFor(() => expect(aiPatches).toEqual([{ completion: { seed: 3 } }, { completion: { seed: null } }]));
  });

  it("changes shortcuts, says so once in the Log as the CLI, and one Undo gives them back", async () => {
    const result = await page.handlePageRequest(edit({ shortcuts: { archive: { key: "e" }, trash: null } }), deps());
    expect(result).toMatchObject({ outcome: "applied", count: 1, ref: expect.stringContaining("undo-settings") });
    expect(saved.get("shortcuts")).toMatchObject({ archive: { key: "e" }, trash: null });
    expect(recorded).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveBeenCalledWith("settings", "Changed a setting via CLI", "", expect.objectContaining({ context: "shortcuts" }));
    undo.undoStack.undo(result.ref!);
    expect(saved.get("shortcuts")).toEqual({});
  });

  it("changes the lists, the color mode and the notifications together, with one Undo for all of them", async () => {
    const result = await page.handlePageRequest(
      edit({ view: { unreadOnly: true, shownFolders: ["inbox", "archive"] }, appearance: { colorMode: "dark" }, notifications: { sound: false, whenOpen: "toast" } }),
      deps(),
    );
    expect(result).toMatchObject({ outcome: "applied", count: 5 });
    expect(saved.get("unreadOnly")).toBe(true);
    expect(saved.get("shownFolders")).toEqual(["inbox", "archive"]);
    expect(saved.get("theme")).toBe("dark");
    expect(notify).toMatchObject({ sound: false, whenOpen: "toast", dockBadge: true });
    expect(recorded).toHaveBeenCalledWith("settings", "Changed 5 settings via CLI", "", expect.objectContaining({ context: expect.stringContaining("view.unreadOnly") }));
    undo.undoStack.undo(result.ref!);
    await vi.waitFor(() => expect(notify).toMatchObject({ sound: true, whenOpen: "quiet" }));
    expect(saved.get("unreadOnly")).toBe(false);
    expect(saved.get("shownFolders")).toEqual(["inbox"]);
    expect(saved.get("theme")).toBe("system");
  });

  it("gives the default back to a shortcut, and leaves alone what already is as asked", async () => {
    await page.handlePageRequest(edit({ shortcuts: { archive: { key: "F9" } } }), deps());
    expect(saved.get("shortcuts")).toEqual({ archive: { key: "F9" } });
    expect(await page.handlePageRequest(edit({ shortcuts: { archive: "default" } }), deps())).toMatchObject({ outcome: "applied" });
    expect(saved.get("shortcuts")).toEqual({});
    expect(await page.handlePageRequest(edit({ shortcuts: { archive: "default" }, view: { unreadOnly: false }, notifications: { sound: true } }), deps())).toEqual({ outcome: "nothing", count: 0 });
  });

  it("waits for notification settings that have not loaded, instead of changing the rest", async () => {
    notify = null;
    await expect(page.handlePageRequest(edit({ notifications: { sound: false } }), deps())).rejects.toThrow(/have not loaded/);
  });
});

describe("categories", () => {
  it("stores a definition change with an Undo and clears assignments for a confirmed deletion", async () => {
    const before = [{ id: "news", name: "News", criteria: "Bulk mail", hue: 10 }];
    const after = [{ ...before[0]!, name: "Newsletters" }];
    const io = deps();
    const result = await page.handlePageRequest({ kind: "category-definitions", before, after }, io);
    expect(io.saveCategories).toHaveBeenCalledWith(after, { expected: before });
    undo.undoStack.undo(result.ref!);
    expect(io.saveCategories).toHaveBeenLastCalledWith(before, { expected: after });
    expect(await page.handlePageRequest({ kind: "category-definitions", before, after: [], deleted: "News" }, io))
      .toEqual({ outcome: "applied", count: 1 });
    expect(io.saveCategories).toHaveBeenLastCalledWith([], { expected: before, orphans: "none" });
  });

  it("file conversations under a category and give the Undo", async () => {
    const result = await page.handlePageRequest(
      { kind: "category", categoryId: "receipts", threads: [{ key: "a:t1", before: null }, { key: "a:t2", before: "news" }] },
      deps(),
    );
    expect(result).toEqual({ outcome: "applied", count: 2, ref: "undo-category-test" });
  });

  it("do nothing for conversations that are already there", async () => {
    const result = await page.handlePageRequest({ kind: "category", categoryId: "news", threads: [{ key: "a:t2", before: "news" }] }, deps());
    expect(result).toEqual({ outcome: "nothing", count: 0 });
  });

  it("report a category the server would not take", async () => {
    const result = await page.handlePageRequest({ kind: "category", categoryId: "fail", threads: [{ key: "a:t1", before: null }] }, deps());
    expect(result.outcome).toBe("failed");
  });
});

describe("block", () => {
  const request = (over: Partial<ListRequest> = {}) => listRequest("block", over);

  it("blocks, says so in the Log as the CLI, and can be undone", async () => {
    const result = await page.handlePageRequest(request(), deps());
    expect(blocklist.getBlockList().senders).toContain("anna@example.com");
    expect(recorded).toHaveBeenCalledWith("mail", "Blocked a sender via CLI", "", expect.objectContaining({ context: "anna@example.com", ref: result.ref }));
    expect(undo.undoStack.has(result.ref!)).toBe(true);
    undo.undoStack.undo(result.ref!);
    expect(blocklist.getBlockList().senders).not.toContain("anna@example.com");
  });

  it("moves the mail already here to the Trash as one action with the block, taken back together", async () => {
    const rows = [mail("1"), mail("2")];
    const result = await page.handlePageRequest(request({ trash: rows }), deps());
    expect(performed).toEqual([{ action: "trash", ids: ["a|inbox|1", "a|inbox|2"] }]);
    // One entry on the stack: the block, with the move folded into it.
    expect(undo.undoStack.entries()).toHaveLength(1);
    expect(undo.undoStack.entries()[0]!.ref).toBe(result.ref);
  });

  it("leaves out what is already blocked, and says nothing changed when that is all of it", async () => {
    blocklist.setBlocked("senders", ["anna@example.com"], true);
    expect(await page.handlePageRequest(request(), deps())).toEqual({ outcome: "nothing", count: 0 });
    const both = await page.handlePageRequest(request({ values: ["anna@example.com", "bob@example.com"] }), deps());
    expect(both.count).toBe(1);
  });

  it("unblocks with --remove and does not move any mail", async () => {
    blocklist.setBlocked("domains", ["spam.test"], true);
    const result = await page.handlePageRequest(request({ entry: "domains", values: ["spam.test"], on: false, trash: [mail("1")] }), deps());
    expect(blocklist.getBlockList().domains).not.toContain("spam.test");
    expect(performed).toEqual([]);
    expect(recorded).toHaveBeenCalledWith("mail", "Unblocked a domain via CLI", "", expect.anything());
    expect(result.outcome).toBe("applied");
  });
});

describe("priority", () => {
  it("marks senders as priority through the page's own function, as the CLI", async () => {
    const request = listRequest("priority");
    const result = await page.handlePageRequest(request, deps());
    expect(result).toMatchObject({ outcome: "applied", count: 1, ref: expect.stringContaining("undo-priority") });
    expect(recorded).toHaveBeenCalledWith("mail", "Marked a sender as priority via CLI", "", expect.anything());
    expect(await page.handlePageRequest(request, deps())).toEqual({ outcome: "nothing", count: 0 });
    undo.undoStack.undo(result.ref!);
    expect(priority.setPriority("senders", ["anna@example.com"], true).applied).toBe(1);
  });
});

describe("mute", () => {
  const request = (over: Partial<ListRequest> = {}) => listRequest("mute", over);

  it("mutes for the accounts named, records it as the CLI and can be undone", async () => {
    const result = await page.handlePageRequest(request(), deps());
    expect(result).toMatchObject({ outcome: "applied", count: 1 });
    expect(JSON.stringify(notify)).toContain("anna@example.com");
    expect(recorded).toHaveBeenCalledWith("notifications", "Muted a sender via CLI", "", expect.objectContaining({ ref: result.ref }));
    undo.undoStack.undo(result.ref!);
    expect(JSON.stringify(notify)).not.toContain("anna@example.com");
  });

  it("mutes a conversation by its id", async () => {
    await page.handlePageRequest(request({ entry: "threads", values: ["a:t1"] }), deps());
    expect(notify!.mutedThreads).toContain("a:t1");
  });

  it("does nothing for what is already muted, and waits for settings that have not loaded", async () => {
    await page.handlePageRequest(request(), deps());
    expect(await page.handlePageRequest(request(), deps())).toEqual({ outcome: "nothing", count: 0 });
    notify = null;
    await expect(page.handlePageRequest(request(), deps())).rejects.toThrow("have not loaded");
  });
});

describe("snooze", () => {
  const until = Date.parse("2099-01-02T09:00:00.000Z");
  const record = { accountId: "a", threadId: "t1", at: 1, until, newest: 1, awaiting: false, firedAt: null, seenAt: null };

  it("snoozes as the CLI, can be undone, and says so when there is nothing to end", async () => {
    snoozeApi.clear.mockResolvedValue({ before: [], after: [] });
    expect(await page.handlePageRequest({ kind: "snooze", rows: [mail("1")], until: null }, deps())).toEqual({ outcome: "nothing", count: 0 });

    const change = { before: [], after: [record] };
    snoozeApi.set.mockResolvedValue(change);
    const result = await page.handlePageRequest({ kind: "snooze", rows: [mail("1")], until }, deps());
    expect(snoozeApi.set).toHaveBeenCalledWith([{ accountId: "a", threadId: "t1" }], until);
    expect(result).toMatchObject({ outcome: "applied", count: 1, ref: expect.stringContaining("undo-snooze") });
    expect(recorded).toHaveBeenCalledWith("mail", expect.stringMatching(/^Snoozed a conversation until .* via CLI$/), "", expect.objectContaining({ ref: result.ref }));
    undo.undoStack.undo(result.ref!);
    expect(snoozeApi.revert).toHaveBeenCalledWith(change);
  });

  it("ends a snooze", async () => {
    snoozeApi.clear.mockResolvedValue({ before: [record], after: [] });
    const result = await page.handlePageRequest({ kind: "snooze", rows: [mail("1")], until: null }, deps());
    expect(snoozeApi.clear).toHaveBeenCalledWith([{ accountId: "a", threadId: "t1" }]);
    expect(result).toMatchObject({ outcome: "applied", count: 1 });
  });
});

describe("merge and split", () => {
  /** A message of conversation `thread`, as the page lists it. */
  const inThread = (id: string, thread: string, date: string, extra: Partial<MessageSummary> = {}): MessageSummary => ({
    ...mail(id),
    threadId: thread,
    date,
    ...extra,
  });
  const change = { before: [], after: [{ accountId: "a", thread: "t2", main: "t1" }] };

  it("merges the conversations into the one that started first, as the CLI, and can be undone", async () => {
    threadsApi.merge.mockResolvedValue(change);
    const rows = [inThread("2", "t2", "2026-11-05T10:00:00.000Z"), inThread("1", "t1", "2026-11-01T10:00:00.000Z")];

    const result = await page.handlePageRequest({ kind: "merge", rows }, deps());

    expect(threadsApi.merge).toHaveBeenCalledWith({ accountId: "a", main: "t1", joining: ["t2"] });
    expect(result).toMatchObject({ outcome: "applied", count: 2, ref: expect.stringContaining("undo-merge") });
    expect(recorded).toHaveBeenCalledWith("mail", "Merged 2 conversations via CLI", "", expect.objectContaining({ ref: result.ref }));
    expect(linksChanged).toHaveBeenCalledTimes(1);

    undo.undoStack.undo(result.ref!);
    await vi.waitFor(() => expect(threadsApi.revert).toHaveBeenCalledWith(change));
    await vi.waitFor(() => expect(linksChanged).toHaveBeenCalledTimes(2));
  });

  it("takes a priority and a mute mark of a joined conversation to the merged one, and back with the merge", async () => {
    threadsApi.merge.mockResolvedValue(change);
    notify!.mutedThreads = ["a:t2"];
    priority.setPriority("threads", ["a:t2"], true);
    const rows = [inThread("1", "t1", "2026-11-01T10:00:00.000Z"), inThread("2", "t2", "2026-11-05T10:00:00.000Z")];

    const result = await page.handlePageRequest({ kind: "merge", rows }, deps());

    expect(priority.hasPriorityMark("threads", "a:t1")).toBe(true);
    expect(notify!.mutedThreads).toContain("a:t1");
    undo.undoStack.undo(result.ref!);
    expect(priority.hasPriorityMark("threads", "a:t1")).toBe(false);
    expect(notify!.mutedThreads).not.toContain("a:t1");
    expect(notify!.mutedThreads).toContain("a:t2");
  });

  it("says nothing changed when the conversations were one already", async () => {
    threadsApi.merge.mockResolvedValue(null);
    const rows = [inThread("1", "t1", "2026-11-01T10:00:00.000Z"), inThread("2", "t2", "2026-11-05T10:00:00.000Z")];
    expect(await page.handlePageRequest({ kind: "merge", rows }, deps())).toEqual({ outcome: "nothing", count: 0 });
    expect(linksChanged).not.toHaveBeenCalled();
  });

  it("passes on a merge the main process refused", async () => {
    threadsApi.merge.mockRejectedValue(new Error("The merged conversations could not be saved."));
    const rows = [inThread("1", "t1", "2026-11-01T10:00:00.000Z"), inThread("2", "t2", "2026-11-05T10:00:00.000Z")];
    await expect(page.handlePageRequest({ kind: "merge", rows }, deps())).rejects.toThrow("could not be saved");
  });

  it("splits the conversations named out of a merged one, or all of them, and can be undone", async () => {
    const taken = { before: [{ accountId: "a", thread: "t2", main: "t1" }], after: [] };
    threadsApi.split.mockResolvedValue(taken);
    const rows = [inThread("1", "t1", "2026-11-01T10:00:00.000Z"), inThread("2", "t1", "2026-11-05T10:00:00.000Z", { linkedFrom: "t2" })];

    const some = await page.handlePageRequest({ kind: "split", rows, which: ["t2"] }, deps());
    expect(threadsApi.split).toHaveBeenCalledWith({ accountId: "a", main: "t1", which: ["t2"] });
    expect(some).toMatchObject({ outcome: "applied", count: 1, ref: expect.stringContaining("undo-split") });
    expect(recorded).toHaveBeenCalledWith("mail", "Split a merged conversation via CLI", "", expect.objectContaining({ ref: some.ref }));

    await page.handlePageRequest({ kind: "split", rows, which: null }, deps());
    expect(threadsApi.split).toHaveBeenLastCalledWith({ accountId: "a", main: "t1" });

    undo.undoStack.undo(some.ref!);
    await vi.waitFor(() => expect(threadsApi.revert).toHaveBeenCalledWith(taken));
  });

  it("leaves a conversation that was never merged alone", async () => {
    const rows = [inThread("1", "t1", "2026-11-01T10:00:00.000Z")];
    expect(await page.handlePageRequest({ kind: "split", rows, which: null }, deps())).toEqual({ outcome: "nothing", count: 0 });
    expect(threadsApi.split).not.toHaveBeenCalled();
  });
});

describe("undo", () => {
  it("takes back one of the actions on the stack", async () => {
    const ran = vi.fn();
    undo.undoStack.push({ ref: "undo-x-1", label: "x", run: ran });
    expect(await page.handlePageRequest({ kind: "undo", ref: "undo-x-1" }, deps())).toEqual({ outcome: "applied", count: 1 });
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it("says so when there is nothing left to take back", async () => {
    expect(await page.handlePageRequest({ kind: "undo", ref: "gone" }, deps())).toEqual({ outcome: "nothing", count: 0 });
  });
});

function original(overrides: Partial<MessageDetail> = {}): MessageDetail {
  return {
    ...mail("9", "anna@example.com"),
    from: { name: "Anna", email: "anna@example.com" },
    to: [{ name: "Me", email: "me@example.com" }, { name: "Bob", email: "bob@example.com" }],
    cc: [{ name: "Cy", email: "cy@example.com" }],
    replyTo: null,
    messageId: "<orig@example.com>",
    references: [],
    html: null,
    text: "Lunch on Friday?",
    attachments: [],
    subject: "Lunch",
    ...overrides,
  };
}

const file = { filename: "plan.pdf", contentType: "application/pdf", contentBase64: "AAAA" };

describe("drafts", () => {
  it("writes a new draft on this computer, tells the Log it was the CLI, and gives the Undo", async () => {
    const result = await page.handlePageRequest(
      {
        kind: "draft",
        op: "create",
        compose: { mode: "new", accountId: "a", to: [{ name: "", email: "anna@example.com" }], subject: "Hello", body: "Hi Anna", attachments: [file] },
      },
      deps(),
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: "draft-1", mode: "new", accountId: "a", subject: "Hello", body: "Hi Anna", bcc: [], attachments: [file] });
    expect(result).toMatchObject({ outcome: "applied", ref: expect.stringContaining("undo-draft"), draft: { id: "draft-1", to: ["anna@example.com"], files: ["plan.pdf"], subject: "Hello" } });
    expect(JSON.stringify(result)).not.toContain("Hi Anna");
    expect(recorded).toHaveBeenCalledWith("drafts", "Wrote a draft via CLI", "", expect.objectContaining({ context: "Hello", ref: result.ref }));
    undo.undoStack.undo(result.ref!);
    await Promise.resolve();
    expect(stored).toEqual([]);
  });

  it("builds a reply the way the composer does: to the sender, Re:, the original quoted apart, threaded", async () => {
    await page.handlePageRequest({ kind: "draft", op: "create", compose: { mode: "reply", accountId: "a", original: original(), body: "Friday works." } }, deps());
    expect(stored[0]).toMatchObject({
      mode: "reply",
      subject: "Re: Lunch",
      body: "Friday works.",
      to: [{ name: "Anna", email: "anna@example.com" }],
      cc: [],
      inReplyTo: { messageId: "<orig@example.com>", mode: "reply" },
    });
    expect(stored[0]!.quoted).toContain("wrote:");
    expect(stored[0]!.quoted).toContain("> Lunch on Friday?");
  });

  it("answers everyone on a reply-all, without the person's own address, and adds the cc that was given", async () => {
    await page.handlePageRequest(
      { kind: "draft", op: "create", compose: { mode: "replyAll", accountId: "a", original: original(), body: "ok", cc: [{ name: "", email: "dee@example.com" }] } },
      deps(),
    );
    expect(stored[0]!.to.map((contact) => contact.email)).toEqual(["anna@example.com", "bob@example.com"]);
    expect(stored[0]!.cc.map((contact) => contact.email)).toEqual(["cy@example.com", "dee@example.com"]);
  });

  it("forwards the original's files only when asked to", async () => {
    const withFile = { ...original(), attachments: [{ id: "2", filename: "a.pdf", contentType: "application/pdf", size: 3 }] };
    const compose = { mode: "forward" as const, accountId: "a", original: withFile, to: [{ name: "", email: "dee@example.com" }] };
    await page.handlePageRequest({ kind: "draft", op: "create", compose }, deps());
    expect(stored[0]!.attachments).toBeUndefined();
    expect(stored[0]!.inReplyTo?.ownFiles).toBe(true);
    stored.length = 0;
    await page.handlePageRequest({ kind: "draft", op: "create", compose: { ...compose, withAttachments: true } }, deps());
    expect(stored[0]!.attachments?.map((file) => file.filename)).toEqual(["a.pdf"]);
  });

  it("builds a forward with what was written above the forwarded message, to the people named", async () => {
    await page.handlePageRequest(
      { kind: "draft", op: "create", compose: { mode: "forward", accountId: "a", original: original(), to: [{ name: "", email: "dee@example.com" }], body: "FYI" } },
      deps(),
    );
    expect(stored[0]).toMatchObject({ mode: "forward", subject: "Fwd: Lunch", to: [{ name: "", email: "dee@example.com" }] });
    expect(stored[0]!.body.startsWith("FYI")).toBe(true);
    expect(stored[0]!.body).toContain("---------- Forwarded message ----------");
    expect(stored[0]!.body).toContain("Lunch on Friday?");
  });

  it("changes a draft: recipients, subject and text are replaced, files are added, and Undo puts it back", async () => {
    const made = await page.handlePageRequest(
      { kind: "draft", op: "create", compose: { mode: "new", accountId: "a", to: [{ name: "", email: "anna@example.com" }], subject: "Old", body: "old text", attachments: [file] } },
      deps(),
    );
    const edited = await page.handlePageRequest(
      {
        kind: "draft",
        op: "edit",
        id: made.draft!.id,
        expected: stored[0]!.savedAt,
        hideLinks: false,
        changes: { to: [{ name: "", email: "bob@example.com" }], subject: "New", body: "new text", attachments: [{ ...file, filename: "more.pdf" }] },
      },
      deps(),
    );
    expect(stored[0]).toMatchObject({ subject: "New", body: "new text", to: [{ name: "", email: "bob@example.com" }] });
    expect(stored[0]!.attachments!.map((item) => item.filename)).toEqual(["plan.pdf", "more.pdf"]);
    expect(recorded).toHaveBeenCalledWith("drafts", "Changed a draft via CLI", "", expect.anything());
    undo.undoStack.undo(edited.ref!);
    await Promise.resolve();
    expect(stored[0]).toMatchObject({ subject: "Old", body: "old text", to: [{ name: "", email: "anna@example.com" }] });
  });

  it("marks its edits as the CLI's, so the draft as it was is kept", async () => {
    const made = await page.handlePageRequest({ kind: "draft", op: "create", compose: { mode: "new", accountId: "a", subject: "Old" } }, deps());
    const own = deps();
    const save = vi.spyOn(own.drafts, "save");
    await page.handlePageRequest({ kind: "draft", op: "edit", id: made.draft!.id, expected: stored[0]!.savedAt, hideLinks: false, changes: { subject: "New" } }, own);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ subject: "New" }), expect.any(String), "cli");
  });

  it("restores a version with a Log row and an Undo", async () => {
    const made = await page.handlePageRequest({ kind: "draft", op: "create", compose: { mode: "new", accountId: "a", subject: "Now" } }, deps());
    const result = await page.handlePageRequest({ kind: "draft", op: "restore", id: made.draft!.id, versionId: "v1", expected: stored[0]!.savedAt }, deps());
    expect(stored[0]!.subject).toBe("Version v1");
    expect(recorded).toHaveBeenCalledWith("drafts", "Restored an earlier version of a draft via CLI", "", expect.objectContaining({ ref: result.ref }));
    undo.undoStack.undo(result.ref!);
    await Promise.resolve();
    expect(stored[0]!.subject).toBe("Now");
  });

  it("leaves what a change does not mention alone", async () => {
    const made = await page.handlePageRequest(
      { kind: "draft", op: "create", compose: { mode: "new", accountId: "a", to: [{ name: "", email: "anna@example.com" }], subject: "Keep", body: "keep" } },
      deps(),
    );
    await page.handlePageRequest({ kind: "draft", op: "edit", id: made.draft!.id, expected: stored[0]!.savedAt, hideLinks: false, changes: { body: "changed" } }, deps());
    expect(stored[0]).toMatchObject({ subject: "Keep", body: "changed", to: [{ name: "", email: "anna@example.com" }] });
  });

  it("puts the signature the settings give under a message and under its new text", async () => {
    const asked: unknown[][] = [];
    signed = async (accountId, mode, written, options) => {
      asked.push([accountId, mode, written, options]);
      return { body: `${written}\n\nAna`, bodyHtml: `<p>${written}</p><p></p><p>Ana</p>` };
    };
    const made = await page.handlePageRequest({ kind: "draft", op: "create", compose: { mode: "new", accountId: "a", body: "Hi" } }, deps());
    expect(stored[0]).toMatchObject({ body: "Hi\n\nAna", bodyHtml: "<p>Hi</p><p></p><p>Ana</p>" });
    await page.handlePageRequest({ kind: "draft", op: "edit", id: made.draft!.id, expected: stored[0]!.savedAt, hideLinks: false, changes: { body: "Hello" } }, deps());
    expect(stored[0]).toMatchObject({ body: "Hello\n\nAna", bodyHtml: "<p>Hello</p><p></p><p>Ana</p>" });
    await page.handlePageRequest({ kind: "draft", op: "create", compose: { mode: "reply", accountId: "a", original: original(), body: "ok" } }, deps());
    expect(stored.find((draft) => draft.mode === "reply")).toMatchObject({ body: "ok\n\nAna", quoted: expect.stringContaining("wrote:") });
    expect(asked).toEqual([
      ["a", "new", "Hi", { below: "" }],
      ["a", "new", "Hello", { below: "", keepFrom: "Hi\n\nAna" }],
      ["a", "reply", "ok", { below: "" }],
    ]);
    signed = async () => null;
  });

  it("keeps the original of a plain-text forward under the signature", async () => {
    const asked: unknown[][] = [];
    signed = async (accountId, mode, written, options) => {
      asked.push([mode, written, options?.below?.startsWith("\n\n---------- Forwarded message")]);
      return { body: `${written}|signed`, bodyHtml: "<p>signed</p>" };
    };
    const made = await page.handlePageRequest(
      { kind: "draft", op: "create", compose: { mode: "forward", accountId: "a", original: original(), to: [{ name: "", email: "dee@example.com" }], body: "FYI" } },
      deps(),
    );
    await page.handlePageRequest({ kind: "draft", op: "edit", id: made.draft!.id, expected: stored[0]!.savedAt, hideLinks: false, changes: { body: "Please read" } }, deps());
    expect(asked).toEqual([["forward", "FYI", true], ["forward", "Please read", false]]);
    signed = async () => null;
  });

  it("keeps the forwarded original when the body of a plain-text forward is edited", async () => {
    const made = await page.handlePageRequest(
      { kind: "draft", op: "create", compose: { mode: "forward", accountId: "a", original: original(), to: [{ name: "", email: "dee@example.com" }], body: "FYI" } },
      deps(),
    );
    expect(stored[0]!.forwarded).toBeUndefined();
    await page.handlePageRequest({ kind: "draft", op: "edit", id: made.draft!.id, expected: stored[0]!.savedAt, hideLinks: false, changes: { body: "Please read" } }, deps());
    expect(stored[0]!.body.startsWith("Please read")).toBe(true);
    expect(stored[0]!.body).not.toContain("FYI");
    expect(stored[0]!.body).toContain("---------- Forwarded message ----------");
    expect(stored[0]!.body).toContain("Lunch on Friday?");
  });

  async function written(compose: Partial<import("@shared/cli-page").DraftCompose>): Promise<string> {
    const made = await page.handlePageRequest({ kind: "draft", op: "create", compose: { mode: "new", accountId: "a", ...compose } }, deps());
    return made.draft!.id;
  }

  const edit = (id: string, changes: import("@shared/cli-page").DraftChanges, over: { hideLinks?: boolean; check?: boolean } = {}) =>
    page.handlePageRequest({ kind: "draft", op: "edit", id, expected: stored[0]!.savedAt, hideLinks: false, changes, ...over }, deps());

  it("writes Markdown and HTML as formatting, with its plain text beside it", async () => {
    const id = await written({ body: "Hi **Anna**" });
    expect(stored[0]).toMatchObject({ body: "Hi Anna", bodyHtml: "<p>Hi <strong>Anna</strong></p>" });
    await edit(id, { body: "<u>Bye</u>" });
    expect(stored[0]).toMatchObject({ body: "Bye", bodyHtml: "<p><u>Bye</u></p>" });
  });

  it("takes literal text as typed", async () => {
    const id = await written({ body: "**Anna**", literal: true });
    expect(stored[0]).toMatchObject({ body: "**Anna**" });
    expect(stored[0]!.bodyHtml).toBeUndefined();
    await edit(id, { passage: { find: "Anna", replace: "_Bo_" }, literal: true });
    expect(stored[0]!.body).toBe("**_Bo_**");
    expect(stored[0]!.bodyHtml).toBeUndefined();
  });

  it("changes one passage and leaves the formatting around it, and Undo puts it back", async () => {
    const id = await written({ body: "**Rent** is due Friday" });
    const result = await edit(id, { passage: { find: "Friday", replace: "Monday" } });
    expect(stored[0]).toMatchObject({ body: "Rent is due Monday", bodyHtml: "<p><strong>Rent</strong> is due Monday</p>" });
    undo.undoStack.undo(result.ref!);
    await Promise.resolve();
    expect(stored[0]!.bodyHtml).toBe("<p><strong>Rent</strong> is due Friday</p>");
  });

  it("changes a passage around a hidden link, keeping the address", async () => {
    const id = await written({ body: "See [this](https://x.test/reset?t=abc) today" });
    await edit(id, { passage: { find: "[this]([link x.test]) today", replace: "[this]([link x.test]) tomorrow" } }, { hideLinks: true });
    expect(stored[0]!.bodyHtml).toBe('<p>See <a href="https://x.test/reset?t=abc">this</a> tomorrow</p>');
  });

  it("changes one passage of a plain draft, which stays plain until formatting goes into it", async () => {
    const id = await written({ body: "Hi\nSee you Friday" });
    await edit(id, { passage: { find: "Friday", replace: "Monday" } });
    expect(stored[0]!.body).toBe("Hi\nSee you Monday");
    expect(stored[0]!.bodyHtml).toBeUndefined();
    await edit(id, { passage: { find: "Monday", replace: "==Monday==" } });
    expect(stored[0]).toMatchObject({ body: "Hi\nSee you Monday", bodyHtml: "<p>Hi</p><p>See you <mark>Monday</mark></p>" });
  });

  it("says why a passage cannot be changed and saves nothing, also when only checking", async () => {
    const id = await written({ body: "one one" });
    expect(await edit(id, { passage: { find: "one", replace: "two" } })).toMatchObject({ outcome: "nothing", refused: expect.stringContaining("2 times") });
    expect(await edit(id, { passage: { find: "three", replace: "two" } }, { check: true })).toMatchObject({ refused: expect.stringContaining("not in the text") });
    expect(await edit(id, { passage: { find: "one one", replace: "two" } }, { check: true })).toEqual({ outcome: "nothing", count: 0 });
    expect(stored[0]!.body).toBe("one one");
  });

  it("changes only what is above the original of a plain-text forward", async () => {
    const id = await written({ mode: "forward", original: original(), to: [{ name: "", email: "dee@example.com" }], body: "FYI" });
    expect(await edit(id, { passage: { find: "Lunch on Friday?", replace: "Dinner?" } })).toMatchObject({ refused: expect.stringContaining("not in the text") });
    await edit(id, { passage: { find: "FYI", replace: "Read this" } });
    expect(stored[0]!.body.startsWith("Read this")).toBe(true);
    expect(stored[0]!.body).toContain("Lunch on Friday?");
  });

  it("deletes a draft and can bring it back", async () => {
    const made = await page.handlePageRequest({ kind: "draft", op: "create", compose: { mode: "new", accountId: "a", subject: "Bye" } }, deps());
    const deleted = await page.handlePageRequest({ kind: "draft", op: "delete", id: made.draft!.id, expected: stored[0]!.savedAt }, deps());
    expect(stored).toEqual([]);
    expect(recorded).toHaveBeenCalledWith("drafts", "Deleted a draft via CLI", "", expect.objectContaining({ context: "Bye" }));
    undo.undoStack.undo(deleted.ref!);
    await Promise.resolve();
    expect(stored.map((draft) => draft.subject)).toEqual(["Bye"]);
  });

  it("says so when the draft is gone", async () => {
    await expect(page.handlePageRequest({ kind: "draft", op: "edit", id: "nope", expected: "", hideLinks: false, changes: { body: "x" } }, deps())).rejects.toThrow("changed");
    await expect(page.handlePageRequest({ kind: "draft", op: "delete", id: "nope", expected: "" }, deps())).rejects.toThrow("changed");
  });
});

describe("cards", () => {
  const card = { action: "invitation", answer: "accept", title: "Standup", when: null, organizer: "anna@example.com", location: null } as const;

  it.each(["reject", "once", "always"] as const)("passes on what the person answered: %s", async (answer) => {
    decision = answer;
    expect(await page.handlePageRequest({ kind: "confirm", card, askId: 1 }, deps())).toEqual({ outcome: "applied", count: 0, decision: answer });
  });
});

describe("unsubscribe", () => {
  it("unsubscribes through the page's own flow and says so in the Log as the CLI, without the full address", async () => {
    const info = vi.spyOn(events, "recordInfo").mockImplementation(() => undefined);
    try {
      const result = await page.handlePageRequest({ kind: "unsubscribe", rows: [mail("1", "deals@shop.test"), mail("2", "news@paper.test")] }, deps());
      expect(result).toMatchObject({ outcome: "applied", count: 2, unsubscribe: { done: 2 } });
      expect(info).toHaveBeenCalledWith("unsubscribe", "Unsubscribed from 2 lists via CLI", "", expect.objectContaining({ context: "deals@shop.test, news@paper.test" }));
    } finally {
      info.mockRestore();
    }
  });

  it("says nothing changed when no list accepted, and passes on the pages the person has to finish", async () => {
    unsubscribed = () => ({ done: 0, manual: [{ sender: "Deals", host: "shop.test" }], failed: [], skipped: 0, alreadyDone: 0 });
    const result = await page.handlePageRequest({ kind: "unsubscribe", rows: [mail("1")] }, deps());
    expect(result).toMatchObject({ outcome: "nothing", count: 0, unsubscribe: { manual: [{ host: "shop.test" }] } });
  });
});
