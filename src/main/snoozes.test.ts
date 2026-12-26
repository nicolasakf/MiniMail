import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Snooze } from "@shared/snooze";
import type { MailFolder, MessageSummary } from "@shared/types";

import { createSnoozeTable } from "./body-store";
import type { Cipher } from "./category-store";
import { SnoozeTable } from "./snooze-table";
import { Snoozes, type SnoozeDeps } from "./snoozes";

const NINE = Date.parse("2026-12-20T09:00:00.000Z");
const HOUR = 60 * 60_000;
const ME = "me@example.com";

function mail(id: string, thread: string, patch: Partial<MessageSummary> & { folder?: MailFolder } = {}): MessageSummary {
  const folder = patch.folder ?? "inbox";
  return {
    id: `a|${folder}|${id}`,
    accountId: "a",
    folder,
    threadId: thread,
    from: { name: "Anna", email: "anna@example.com" },
    to: [{ name: "Me", email: ME }],
    subject: `Subject ${id}`,
    snippet: "",
    date: new Date(NINE - HOUR).toISOString(),
    unread: false,
    pinned: false,
    answered: false,
    hasAttachments: false,
    signal: "person",
    categoryId: null,
    ...patch,
  };
}
const sent = (id: string, thread: string, patch: Partial<MessageSummary> = {}) =>
  mail(id, thread, { folder: "sent", from: { name: "Me", email: ME }, to: [{ name: "Anna", email: "anna@example.com" }], ...patch });

/** Reversed text stands in for the keychain. */
const cipher: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from([...text].reverse().join(""), "utf8"),
  decryptString: (data) => [...data.toString("utf8")].reverse().join(""),
};

let db: DatabaseSync;
let now: number;
let awake: boolean;
let online: boolean;
let rows: MessageSummary[];
let links: Map<string, string>;
let reminded: { snooze: Snooze; message: MessageSummary }[][];
let refresh: ReturnType<typeof vi.fn<(accounts: string[]) => Promise<unknown>>>;
let changed: ReturnType<typeof vi.fn<() => void>>;

const resolve = (_account: string, thread: string) => links.get(thread) ?? thread;
const launch = (over: Partial<SnoozeDeps> = {}) =>
  new Snoozes(new SnoozeTable(db, cipher), {
    resolve,
    messages: async (target) => rows.filter((row) => row.accountId === target.accountId && resolve("a", row.threadId) === resolve("a", target.threadId)),
    own: () => new Set([ME]),
    refresh,
    awake: () => awake,
    ready: () => awake && online,
    remind: (due) => void reminded.push(due),
    changed,
    now: () => now,
    ...over,
  });
const t1 = { accountId: "a", threadId: "t1" };

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  createSnoozeTable(db);
  now = NINE;
  awake = true;
  online = true;
  rows = [mail("1", "t1")];
  links = new Map();
  reminded = [];
  refresh = vi.fn(async () => undefined);
  changed = vi.fn();
});

describe("snoozing a conversation", () => {
  it("puts it away until its time, then brings it back once, even across a restart", async () => {
    const snoozes = launch();
    await snoozes.set([t1], NINE + HOUR);
    expect(snoozes.isWaiting(t1)).toBe(true);
    await snoozes.check();
    expect(reminded).toEqual([]);

    now = NINE + HOUR;
    const restarted = launch();
    await restarted.check();
    expect(reminded).toHaveLength(1);
    expect(reminded[0]![0]).toMatchObject({ snooze: { awaiting: false, firedAt: now }, message: { id: "a|inbox|1" } });
    expect(restarted.isWaiting(t1)).toBe(false);
    expect(restarted.isSnoozed(t1)).toBe(true);

    await launch().check();
    expect(reminded).toHaveLength(1);
  });

  it("stays back until it is opened, however long, and keeps its record after", async () => {
    const snoozes = launch();
    await snoozes.set([t1], NINE + HOUR);
    snoozes.seen([t1]); // Looking at one that still waits changes nothing.
    expect(snoozes.isWaiting(t1)).toBe(true);
    now = NINE + 100 * HOUR;
    await snoozes.check();
    snoozes.seen([t1]);
    expect(snoozes.isSnoozed(t1)).toBe(false);
    expect(snoozes.list()).toMatchObject([{ threadId: "t1", seenAt: now }]);
  });

  it("announces the ones due together at once, and those missed while asleep when it wakes", async () => {
    rows.push(mail("2", "t2"));
    const snoozes = launch();
    await snoozes.set([t1, { accountId: "a", threadId: "t2" }], NINE + HOUR);
    now = NINE + 5 * HOUR;
    awake = false;
    await snoozes.check();
    expect(reminded).toEqual([]);
    awake = true;
    await snoozes.check();
    expect(reminded).toHaveLength(1);
    expect(reminded[0]).toHaveLength(2);
  });

  it("comes back right away when somebody answers, but not for the person's own reply", async () => {
    const snoozes = launch();
    await snoozes.set([t1], NINE + 24 * HOUR);
    rows.push(sent("2", "t1", { date: new Date(NINE + HOUR).toISOString() }));
    await snoozes.check();
    expect(snoozes.isWaiting(t1)).toBe(true);
    rows.push(mail("3", "t1", { date: new Date(NINE + 2 * HOUR).toISOString() }));
    await snoozes.check();
    expect(snoozes.list()).toEqual([]);
    expect(reminded).toEqual([]);
  });

  it("keeps one that is back on top when more mail arrives before it is opened", async () => {
    const snoozes = launch();
    await snoozes.set([t1], NINE + HOUR);
    now = NINE + HOUR;
    await snoozes.check();
    rows.push(mail("2", "t1", { date: new Date(now + 1).toISOString() }));
    await snoozes.check();
    expect(snoozes.isSnoozed(t1)).toBe(true);
  });

  it("goes off without the network, and drops one whose conversation was deleted", async () => {
    online = false;
    const snoozes = launch();
    await snoozes.set([t1, { accountId: "a", threadId: "gone" }], NINE + HOUR);
    now = NINE + HOUR;
    await snoozes.check();
    expect(refresh).not.toHaveBeenCalled();
    expect(reminded[0]!.map(({ snooze }) => snooze.threadId)).toEqual(["t1"]);
    expect(snoozes.list().map((snooze) => snooze.threadId)).toEqual(["t1"]);
  });
});

describe("waiting for a reply", () => {
  beforeEach(() => (rows = [sent("1", "t1")]));

  it("reminds when nobody answered", async () => {
    const snoozes = launch();
    await snoozes.set([t1], NINE + HOUR);
    now = NINE + HOUR;
    await snoozes.check();
    expect(refresh).toHaveBeenCalledWith(["a"]);
    expect(reminded[0]![0]).toMatchObject({ snooze: { awaiting: true } });
  });

  it("looks for a reply on the server first, and says nothing when there is one", async () => {
    refresh.mockImplementation(async () => void rows.push(mail("2", "t1", { date: new Date(NINE + 1).toISOString() })));
    const snoozes = launch();
    await snoozes.set([t1], NINE + HOUR);
    now = NINE + HOUR;
    await snoozes.check();
    expect(reminded).toEqual([]);
    expect(snoozes.list()).toEqual([]);
  });

  it("waits for the network, since only the server knows, but not for one that fails", async () => {
    refresh.mockRejectedValue(new Error("server down"));
    online = false;
    const snoozes = launch();
    await snoozes.set([t1], NINE + HOUR);
    now = NINE + HOUR;
    await snoozes.check();
    expect(reminded).toEqual([]);
    online = true;
    await snoozes.check();
    expect(reminded).toHaveLength(1);
  });

  it("ends when the reply arrives after the reminder", async () => {
    const snoozes = launch();
    await snoozes.set([t1], NINE + HOUR);
    now = NINE + HOUR;
    await snoozes.check();
    rows.push(mail("2", "t1", { date: new Date(now + 1).toISOString() }));
    await snoozes.check();
    expect(snoozes.list()).toEqual([]);
  });

  it("does not wait for a reply to a note the person sent themselves", async () => {
    rows = [sent("1", "t1", { to: [{ name: "Me", email: ME }] })];
    const { after } = await launch().set([t1], NINE + HOUR);
    expect(after[0]!.awaiting).toBe(false);
  });
});

describe("changing and undoing", () => {
  it("replaces the time, and takes each change back", async () => {
    const snoozes = launch();
    const first = await snoozes.set([t1], NINE + HOUR);
    const second = await snoozes.set([t1], NINE + 2 * HOUR);
    expect(second.before).toEqual(first.after);
    snoozes.revert(second);
    expect(snoozes.list()[0]!.until).toBe(NINE + HOUR);
    const cleared = snoozes.clear([t1]);
    expect(snoozes.list()).toEqual([]);
    snoozes.revert(cleared);
    expect(launch().list()).toEqual(first.after);
    snoozes.revert(first);
    expect(launch().list()).toEqual([]);
  });

  it("does not lose a time changed while the server was being asked", async () => {
    const snoozes = launch({ refresh: async () => void (await snoozes.set([t1], NINE + 48 * HOUR)) });
    await snoozes.set([t1], NINE + HOUR);
    now = NINE + HOUR;
    await snoozes.check();
    expect(reminded).toEqual([]);
    expect(snoozes.list()[0]!.until).toBe(NINE + 48 * HOUR);
  });

  it("follows a merge and a split without being told", async () => {
    rows.push(mail("2", "t2"));
    const snoozes = launch();
    await snoozes.set([{ accountId: "a", threadId: "t2" }], NINE + HOUR);
    links.set("t2", "t1");
    expect(snoozes.list().map((snooze) => snooze.threadId)).toEqual(["t1"]);
    expect(snoozes.isWaiting(t1)).toBe(true);
    links.clear();
    expect(snoozes.isWaiting(t1)).toBe(false);
  });

  it("forgets a removed account, and does not write its thread ids in the clear", async () => {
    const snoozes = launch();
    await snoozes.set([t1], NINE + HOUR);
    const row = db.prepare("SELECT thread, data FROM snoozes").get() as { thread: string; data: Uint8Array };
    expect(row.thread).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(row.data).toString("utf8")).not.toContain("threadId");
    snoozes.dropAccount("a");
    expect(snoozes.list()).toEqual([]);
    expect(launch().list()).toEqual([]);
  });

  it("changes nothing in memory when the table refuses the write", async () => {
    const snoozes = launch();
    db.exec("DROP TABLE snoozes");
    await expect(snoozes.set([t1], NINE + HOUR)).rejects.toThrow();
    expect(snoozes.list()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });
});
