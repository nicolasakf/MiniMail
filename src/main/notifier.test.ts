import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_NOTIFICATION_SETTINGS, type NotificationSettings, type NotifyFolder } from "@shared/notifications";
import type { ListResult, MessageSummary } from "@shared/types";

import { NotificationSettingsStore } from "./notification-settings";
import { sectionAt, seedSection } from "./test-settings";
import { Notifier, type ShownNotification } from "./notifier";

/** Noon local time, so the clock reads the same in every time zone. */
const NOW = new Date(2026, 10, 12, 12, 0, 0);

function message(id: string, patch: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id: `a1|inbox|${id}`,
    accountId: "a1",
    folder: "inbox",
    threadId: `t${id}`,
    from: { name: `Sender ${id}`, email: `s${id}@acme.com` },
    to: [],
    subject: `Subject ${id}`,
    snippet: `Preview ${id}`,
    date: new Date(NOW.getTime() - 60_000).toISOString(),
    unread: true,
    pinned: false,
    answered: false,
    hasAttachments: false,
    signal: "person",
    categoryId: null,
    ...patch,
  };
}

function setup(initial: Partial<NotificationSettings> = {}) {
  let settings: NotificationSettings = { ...structuredClone(DEFAULT_NOTIFICATION_SETTINGS), whenOpen: "notification", ...initial };
  const folders: Record<NotifyFolder, MessageSummary[]> = { inbox: [], archive: [], spam: [], trash: [] };
  const shown: ShownNotification[] = [];
  const toasts: ShownNotification[] = [];
  let pageOpen = true;
  const badge: number[] = [];
  let clock = NOW.getTime();
  let focused = false;
  let awake = true;
  const priority = new Set<string>();
  const snoozed = new Set<string>();
  const codes = new Map<string, string>();
  const codeLookup = vi.fn(async (item: MessageSummary) => codes.get(item.id) ?? null);
  const notifier = new Notifier({
    settings: () => settings,
    isPriority: (item) => priority.has(item.from.email),
    snoozed: (item) => snoozed.has(item.threadId),
    own: () => new Set(["me@acme.com"]),
    list: async (folder): Promise<ListResult> => ({ messages: [...folders[folder]], errors: [] }),
    accountIds: () => ["a1"],
    focused: () => focused,
    awake: () => awake,
    show: (notification) => {
      shown.push(notification);
    },
    toast: (notification) => {
      if (pageOpen) toasts.push(notification);
      return pageOpen;
    },
    setBadge: (count) => badge.push(count),
    code: codeLookup,
    now: () => new Date(clock),
  });
  return {
    notifier,
    folders,
    shown,
    toasts,
    badge,
    codeLookup,
    snoozed,
    /** Marks these sender addresses as priority. */
    priority: (...emails: string[]) => emails.forEach((email) => priority.add(email)),
    /** Registers a verification code for a message id. */
    code: (id: string, value: string) => codes.set(id, value),
    set: (patch: Partial<NotificationSettings>) => (settings = { ...settings, ...patch }),
    focus: (value: boolean) => (focused = value),
    sleep: (value: boolean) => (awake = !value),
    page: (value: boolean) => (pageOpen = value),
    /** Moves the clock forward and checks. */
    check: async (ms = 10_000) => {
      clock += ms;
      await notifier.check();
    },
    /** Moves the clock and the timers forward together, so a check that was postponed runs. */
    wait: async (ms: number) => {
      clock += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
  };
}

describe("Notifier", () => {
  it("learns what is already there without notifying, then notifies only for new mail", async () => {
    const t = setup();
    t.folders.inbox = [message("1")];
    await t.check();
    expect(t.shown).toHaveLength(0);

    t.folders.inbox = [message("2"), message("1")];
    await t.check();
    expect(t.shown).toEqual([
      {
        title: "Sender 2",
        body: "Subject 2\nPreview 2",
        silent: false,
        open: { accountId: "a1", threadId: expect.any(String), folder: "inbox" },
      },
    ]);

    await t.check();
    expect(t.shown).toHaveLength(1); // The same message never notifies twice.
  });

  it("does not look while the computer sleeps, and tells what arrived once it wakes", async () => {
    const t = setup();
    await t.check();
    t.sleep(true);
    t.folders.inbox = [message("1")];
    await t.check();
    expect(t.shown).toHaveLength(0);
    t.sleep(false);
    await t.check();
    expect(t.shown).toHaveLength(1);
  });

  it("does not notify for Spam or Trash by default", async () => {
    const t = setup();
    await t.check();
    t.folders.spam = [message("3", { id: "a1|spam|3", folder: "spam" })];
    t.folders.trash = [message("4", { id: "a1|trash|4", folder: "trash" })];
    await t.check();
    expect(t.shown).toHaveLength(0);
  });

  it("notifies for Spam once the user opts in, and names the folder", async () => {
    const t = setup({ folders: ["inbox", "spam"] });
    await t.check();
    t.folders.spam = [message("3", { id: "a1|spam|3", folder: "spam" })];
    await t.check();
    expect(t.shown.map((item) => item.title)).toEqual(["Spam · Sender 3"]);
  });

  it("does not announce mail the user moved into another folder", async () => {
    const t = setup({ folders: ["inbox", "archive"] });
    await t.check();
    t.folders.archive = [message("5", { id: "a1|archive|5", folder: "archive" })];
    t.notifier.userMoved();
    await t.check();
    expect(t.shown).toHaveLength(0);
  });

  it("ignores old messages that merely appear in a watched folder", async () => {
    const t = setup();
    await t.check();
    t.folders.inbox = [message("6", { date: new Date(NOW.getTime() - 3 * 3600_000).toISOString() })];
    await t.check();
    expect(t.shown).toHaveLength(0);
  });

  it("applies category, account and sender filters", async () => {
    const t = setup({
      categories: { mode: "only", ids: ["work"] },
      mutedSenders: ["@acme.com"],
    });
    await t.check();
    t.folders.inbox = [message("7", { categoryId: "work" }), message("8", { categoryId: "work", from: { name: "Bo", email: "bo@ok.com" } })];
    await t.check();
    expect(t.shown.map((item) => item.title)).toEqual(["Bo"]);
  });

  it("notifies for priority mail despite muted conversations, muted senders and the category filter", async () => {
    const t = setup({
      categories: { mode: "only", ids: ["work"] },
      mutedSenders: ["@acme.com"],
      mutedThreads: ["a1:t20", "a1:t22"],
    });
    t.priority("s20@acme.com", "s21@acme.com", "s22@other.com");
    await t.check();
    t.folders.inbox = [
      message("20", { categoryId: "promo" }), // Priority sender, muted domain, excluded category.
      message("21", { categoryId: null }), // Priority sender, muted domain, no category.
      message("22", { from: { name: "Cy", email: "s22@other.com" } }), // Priority sender in a muted conversation.
      message("23"), // Not priority: muted domain, so silent.
    ];
    await t.check();
    expect(t.shown.map((item) => item.title).sort()).toEqual(["Cy", "Sender 20", "Sender 21"]);
  });

  it("keeps the account switch, the folders and read mail ahead of priority", async () => {
    const t = setup({ accounts: { a1: { enabled: false } } });
    t.priority("s24@acme.com");
    await t.check();
    t.folders.inbox = [message("24")];
    await t.check();
    expect(t.shown).toHaveLength(0);

    const folders = setup();
    folders.priority("s25@acme.com", "s26@acme.com");
    await folders.check();
    folders.folders.spam = [message("25", { folder: "spam" })];
    folders.folders.inbox = [message("26", { unread: false })];
    await folders.check();
    expect(folders.shown).toHaveLength(0);
  });

  it("does not hold priority mail back for the AI sorter", async () => {
    const t = setup({ categories: { mode: "only", ids: ["work"] } });
    t.priority("s27@acme.com");
    await t.check();
    t.folders.inbox = [message("27", { sorting: true }), message("28", { sorting: true })];
    await t.check();
    expect(t.shown.map((item) => item.title)).toEqual(["Sender 27"]); // 28 waits for its category.
  });

  it("waits for the AI sorter before judging a category", async () => {
    const t = setup({ categories: { mode: "only", ids: ["work"] } });
    await t.check();
    t.folders.inbox = [message("9", { sorting: true })]; // Rule-based category for now: none.
    await t.check();
    expect(t.shown).toHaveLength(0);

    t.folders.inbox = [message("9", { categoryId: "work" })]; // The sorter answered.
    await t.check();
    expect(t.shown).toHaveLength(1);
  });

  it("does not hold a message back for sorting that is for other mail", async () => {
    const t = setup({ categories: { mode: "only", ids: ["work"] } });
    await t.check();
    t.folders.inbox = [message("15", { categoryId: "work" }), message("16", { sorting: true })];
    await t.check();
    expect(t.shown.map((item) => item.title)).toEqual(["Sender 15"]); // 16 is still being sorted.
  });

  it("stops waiting for the sorter after a grace period and uses the category it has", async () => {
    const t = setup({ categories: { mode: "except", ids: ["promo"] } });
    await t.check();
    t.folders.inbox = [message("14", { sorting: true })];
    await t.check(5_000);
    expect(t.shown).toHaveLength(0);
    await t.check(31_000); // Still sorting, but the wait is over: judged by the category it has (none).
    expect(t.shown.map((item) => item.title)).toEqual(["Sender 14"]);
  });

  describe("with timers", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("runs a check that came inside the gap when the gap ends, instead of dropping it", async () => {
      const t = setup({ categories: { mode: "only", ids: ["work"] } });
      await t.check();
      t.folders.inbox = [message("17", { sorting: true })];
      await t.check();
      expect(t.shown).toHaveLength(0);

      // The sorter answers a second later and asks for a check: too soon after the last one.
      t.folders.inbox = [message("17", { categoryId: "work" })];
      await t.check(1_000);
      expect(t.shown).toHaveLength(0);
      await t.wait(3_000);
      expect(t.shown.map((item) => item.title)).toEqual(["Sender 17"]);
    });

    it("checks again when a message's wait for the sorter runs out, with nothing else to wake it", async () => {
      const t = setup({ categories: { mode: "except", ids: ["promo"] } });
      await t.check();
      t.folders.inbox = [message("18", { sorting: true })];
      await t.check();
      expect(t.shown).toHaveLength(0);
      await t.wait(31_000);
      expect(t.shown.map((item) => item.title)).toEqual(["Sender 18"]);
    });
  });

  it("stays quiet while focused when asked to", async () => {
    const u = setup({ whenOpen: "quiet" });
    await u.check();
    u.focus(true);
    u.folders.inbox = [message("11")];
    await u.check();
    expect(u.shown).toHaveLength(0);
    expect(u.toasts).toHaveLength(0);
  });

  it("shows a toast instead of a notification while focused, and a notification otherwise", async () => {
    const u = setup({ whenOpen: "toast" });
    await u.check();
    u.focus(true);
    u.folders.inbox = [message("11")];
    await u.check();
    expect(u.shown).toHaveLength(0);
    expect(u.toasts.map((item) => item.title)).toEqual(["Sender 11"]);
    expect(u.toasts[0].open).toEqual(expect.objectContaining({ threadId: "t11" }));

    u.focus(false);
    u.folders.inbox = [message("12"), message("11")];
    await u.check();
    expect(u.shown.map((item) => item.title)).toEqual(["Sender 12"]);
    expect(u.toasts).toHaveLength(1);
  });

  it("falls back to a notification when there is no page to show the toast in", async () => {
    const u = setup({ whenOpen: "toast" });
    await u.check();
    u.focus(true);
    u.page(false);
    u.folders.inbox = [message("11")];
    await u.check();
    expect(u.shown.map((item) => item.title)).toEqual(["Sender 11"]);
  });

  it("notifies while focused when asked to, with no toast", async () => {
    const u = setup({ whenOpen: "notification" });
    await u.check();
    u.focus(true);
    u.folders.inbox = [message("11")];
    await u.check();
    expect(u.shown.map((item) => item.title)).toEqual(["Sender 11"]);
    expect(u.toasts).toHaveLength(0);
  });

  it("follows each account's own choice while focused", async () => {
    const u = setup({ whenOpen: "quiet", accounts: { a1: { whenOpen: "toast" } } });
    await u.check();
    u.focus(true);
    u.folders.inbox = [message("11")];
    await u.check();
    expect(u.toasts).toHaveLength(1);
    expect(u.shown).toHaveLength(0);
  });

  it("combines a burst into one toast too", async () => {
    const u = setup({ whenOpen: "toast" });
    await u.check();
    u.focus(true);
    u.folders.inbox = ["1", "2", "3", "4"].map((id) => message(id));
    await u.check();
    expect(u.toasts.map((item) => item.title)).toEqual(["4 new messages"]);
    expect(u.shown).toHaveLength(0);
  });

  it("combines a burst into one notification, or keeps them apart when asked", async () => {
    const burst = ["1", "2", "3", "4", "5"].map((id) => message(id));
    const grouped = setup();
    await grouped.check();
    grouped.folders.inbox = burst;
    await grouped.check();
    expect(grouped.shown).toHaveLength(1);
    expect(grouped.shown[0].title).toBe("5 new messages");
    expect(grouped.shown[0].body).toMatch(/^From Sender \d, Sender \d and 3 others$/);

    const apart = setup({ groupBursts: false });
    await apart.check();
    apart.folders.inbox = burst;
    await apart.check();
    expect(apart.shown).toHaveLength(5);
  });

  it("hides details and the sound when asked", async () => {
    const t = setup({ content: "hidden", sound: false });
    await t.check();
    t.folders.inbox = [message("12")];
    await t.check();
    expect(t.shown).toEqual([{ title: "New mail", body: "", silent: true, open: expect.objectContaining({ accountId: "a1" }) }]);

    const s = setup({ content: "sender" });
    await s.check();
    s.folders.inbox = [message("13")];
    await s.check();
    expect(s.shown).toEqual([{ title: "Sender 13", body: "New message", silent: false, open: expect.objectContaining({ accountId: "a1" }) }]);
  });

  it("keeps the Dock badge at the unread Inbox count, excluding silenced accounts", async () => {
    const t = setup();
    t.folders.inbox = [message("1"), message("2"), message("3", { unread: false })];
    await t.check();
    expect(t.badge.at(-1)).toBe(2);

    t.set({ accounts: { a1: { enabled: false } } });
    await t.check();
    expect(t.badge.at(-1)).toBe(0);

    t.set({ accounts: {}, dockBadge: false });
    await t.check();
    expect(t.badge.at(-1)).toBe(0);
  });

  it("clears everything and learns silently when switched off and on again", async () => {
    const t = setup();
    t.folders.inbox = [message("1")];
    await t.check();
    t.set({ enabled: false });
    await t.check();
    expect(t.badge.at(-1)).toBe(0);

    t.folders.inbox = [message("2"), message("1")];
    t.set({ enabled: true });
    await t.check();
    expect(t.shown).toHaveLength(0);
  });

  it("sends a sample notification that opens the newest Inbox conversation", async () => {
    const t = setup({ sound: false });
    await t.notifier.test();
    expect(t.shown).toEqual([{ title: "MiniMail", body: "This is how a notification will look.", silent: true }]);

    const newer = { ...message("2"), date: new Date(NOW.getTime()).toISOString() };
    t.folders.inbox = [message("1"), newer];
    t.shown.length = 0;
    await t.notifier.test();
    expect(t.shown[0].open).toEqual({ accountId: "a1", threadId: newer.threadId, folder: "inbox" });
  });

  it("answers how the sample ended when the system reports it", async () => {
    const t = setup();
    expect(await t.notifier.test()).toEqual({ status: "shown" });
    const refused = new Notifier({
      settings: () => DEFAULT_NOTIFICATION_SETTINGS,
      list: async () => ({ messages: [], errors: [] }),
      accountIds: () => ["a1"],
      focused: () => false,
      show: async () => ({ status: "not-allowed" }),
      toast: () => false,
      setBadge: () => undefined,
    });
    expect(await refused.test()).toEqual({ status: "not-allowed" });
  });

  it("includes a verification code on an in-app toast when full content is shown, and leaves it off otherwise", async () => {
    const t = setup({ whenOpen: "toast", content: "full" });
    t.focus(true);
    await t.check();

    const m1 = message("1");
    t.code(m1.id, "482910");
    t.folders.inbox = [m1];
    await t.check();
    expect(t.toasts).toHaveLength(1);
    expect(t.toasts[0]?.code).toBe("482910");

    // When notification content is hidden or sender-only, the code is not looked up or sent.
    t.set({ content: "hidden" });
    t.codeLookup.mockClear();
    const m2 = message("2");
    t.code(m2.id, "991122");
    t.folders.inbox = [m2, m1];
    await t.check();
    expect(t.toasts).toHaveLength(2);
    expect(t.toasts[1]?.code).toBeUndefined();
    expect(t.codeLookup).not.toHaveBeenCalled();

    // System notifications (window not focused) never look up or carry a toast code.
    t.set({ content: "full" });
    t.focus(false);
    const m3 = message("3");
    t.code(m3.id, "776655");
    t.folders.inbox = [m3, m2, m1];
    await t.check();
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]?.code).toBeUndefined();
    expect(t.codeLookup).not.toHaveBeenCalled();
  });
});

describe("NotificationSettingsStore", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "minimail-notify-"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts from the defaults and remembers a change", () => {
    const path = join(dir, "settings.json");
    const store = new NotificationSettingsStore(sectionAt(path, "notifications"));
    expect(store.get()).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    store.set({ ...store.get(), sound: false, folders: ["inbox", "archive"] });
    expect(new NotificationSettingsStore(sectionAt(path, "notifications")).get()).toMatchObject({ sound: false, folders: ["inbox", "archive"] });
  });

  it("keeps saved choices and fills in newer ones from an older file", () => {
    const path = join(dir, "settings.json");
    seedSection(path, "notifications", { sound: false });
    expect(new NotificationSettingsStore(sectionAt(path, "notifications")).get()).toEqual({ ...DEFAULT_NOTIFICATION_SETTINGS, sound: false });
  });

  it("falls back to the defaults when the file is damaged", () => {
    const path = join(dir, "settings.json");
    seedSection(path, "notifications", { folders: ["bogus"] });
    expect(new NotificationSettingsStore(sectionAt(path, "notifications")).get()).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
  });

  it("uses an account's own sound and detail choices", async () => {
    const t = setup({ accounts: { a1: { sound: false, content: "hidden" } } });
    await t.check();
    t.folders.inbox = [message("1")];
    await t.check();
    expect(t.shown).toEqual([{ title: "New mail", body: "", silent: true, open: expect.objectContaining({ accountId: "a1" }) }]);
  });
});

describe("reminders of snoozed conversations", () => {
  it("names who the conversation is with, despite mutes and folders, and opens it", () => {
    const t = setup({ mutedSenders: ["@acme.com"], mutedThreads: ["a1:t1"], folders: [] });
    t.notifier.remind([{ message: message("1", { folder: "archive" }), awaiting: false }]);
    expect(t.shown).toEqual([
      { title: "Back from snooze: Sender 1", body: "Subject 1", silent: false, open: { accountId: "a1", threadId: "t1", folder: "archive", messageId: "a1|inbox|1" } },
    ]);
  });

  it("says nobody replied, naming who the message went to", () => {
    const t = setup();
    const mine = message("1", { folder: "sent", from: { name: "Me", email: "me@acme.com" }, to: [{ name: "Anna", email: "anna@x.com" }] });
    t.notifier.remind([{ message: mine, awaiting: true }]);
    expect(t.shown[0]).toMatchObject({ title: "No reply yet: Anna", open: { folder: "sent" } });
  });

  it("shows one notification for several due at once", () => {
    const t = setup();
    t.notifier.remind(["1", "2", "3"].map((id) => ({ message: message(id), awaiting: false })));
    expect(t.shown).toEqual([{ title: "3 conversations are back from snooze", body: "Sender 1, Sender 2 and 1 other", silent: false }]);
  });

  it("keeps to the account's detail, sound and switch", () => {
    const hidden = setup({ content: "hidden", sound: false });
    hidden.notifier.remind([{ message: message("1"), awaiting: false }]);
    expect(hidden.shown[0]).toMatchObject({ title: "Back from snooze", body: "", silent: true });
    const sender = setup({ content: "sender" });
    sender.notifier.remind([{ message: message("1"), awaiting: false }]);
    expect(sender.shown[0]).toMatchObject({ title: "Back from snooze: Sender 1", body: "" });
    const off = setup({ enabled: false });
    off.notifier.remind([{ message: message("1"), awaiting: false }]);
    expect(off.shown).toEqual([]);
  });

  it("is a toast with MiniMail in front, unless system notifications were chosen for that", () => {
    const quiet = setup({ whenOpen: "quiet" });
    quiet.focus(true);
    quiet.notifier.remind([{ message: message("1"), awaiting: false }]);
    expect([quiet.toasts.length, quiet.shown.length]).toEqual([1, 0]);
    const system = setup({ whenOpen: "notification" });
    system.focus(true);
    system.notifier.remind([{ message: message("1"), awaiting: false }]);
    expect([system.toasts.length, system.shown.length]).toEqual([0, 1]);
  });

  it("leaves what is snoozed out of the Dock badge", async () => {
    const t = setup();
    t.folders.inbox = [message("1"), message("2")];
    t.snoozed.add("t1");
    await t.check();
    expect(t.badge.at(-1)).toBe(1);
  });
});
