import { describe, expect, it, vi } from "vitest";

import type { MailActionResult, MailFolder, MessageSummary } from "@shared/types";
import { MOVE_FOLDERS } from "@shared/threads";
import { MailActions } from "./mail-actions";

const folders = new Set<MailFolder>(MOVE_FOLDERS);
const accounts = new Set(["a"]);
const mail = (nativeId: string, folder: MailFolder = "inbox"): MessageSummary => ({
  id: `a|${folder}|${nativeId}`,
  accountId: "a",
  folder,
  internetId: `<${nativeId}@example.com>`,
  threadId: nativeId,
  from: { name: "Sender", email: "sender@example.com" },
  to: [],
  subject: nativeId,
  snippet: "",
  date: "2026-01-01T12:00:00Z",
  unread: true,
  pinned: false,
  answered: false,
  hasAttachments: false,
  signal: "person",
  categoryId: null,
});
const tick = async () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("mail action reconciliation", () => {
  it("keeps command order for tied dates, the first matching flags and no extra copies", () => {
    const [one, two, three] = ["1", "2", "3"].map((id) => mail(id));
    const actions = new MailActions(vi.fn(), vi.fn(), vi.fn());
    const { batch } = actions.enqueue("markRead", [three, one, mail("missing")], true);
    const pinned = { ...one, folder: "pinned" as const, id: "a|pinned|1", pinned: true };
    const rows = Object.freeze([pinned, one, two, three]);
    expect(actions.project(rows, folders)).toEqual([
      two,
      { ...three, unread: false },
      { ...one, pinned: true, unread: false },
    ]);
    expect(actions.project(rows, new Set(["pinned"]))).toEqual([{ ...pinned, unread: false }]);
    expect(actions.revert(batch)).toBe(true);
    expect(actions.project(rows, folders)).toEqual(rows);
  });

  it("matches moved copies by internet id or by headers where one id is missing", () => {
    const one = mail("1");
    const two = { ...mail("2"), internetId: undefined };
    const copy = { ...one, folder: "archive" as const, id: "a|archive|one", subject: "Updated subject" };
    const other = { ...copy, accountId: "b", id: "b|archive|one" };
    const different = { ...one, id: "a|inbox|different", internetId: "<other@example.com>" };
    const rows = [copy, other, different, one, { ...one, id: "a|inbox|copy", internetId: undefined }, mail("2", "archive")];
    const actions = new MailActions(vi.fn(), vi.fn(), vi.fn());
    const { batch } = actions.enqueue("trash", [one, two], true);
    expect(actions.project(rows, folders)).toEqual([
      other,
      different,
      { ...one, folder: "trash" },
      { ...mail("2"), folder: "trash" },
    ]);
    actions.revert(batch);
  });

  it("lets a second move see the first move's replacement and remove it", () => {
    const one = mail("1");
    const copy = { ...one, id: "a|archive|other", folder: "archive" as const };
    const actions = new MailActions(vi.fn(), vi.fn(), vi.fn());
    const archive = actions.enqueue("archive", [one], true);
    const trash = actions.enqueue("trash", [copy], true);
    expect(actions.project([one, copy], folders)).toEqual([{ ...one, id: copy.id, folder: "trash" }]);
    actions.revert(trash.batch);
    expect(actions.project([one, copy], folders)).toEqual([{ ...one, folder: "archive" }]);
    actions.revert(archive.batch);
  });

  it("keeps the last click visible and sends opposing read writes in order", async () => {
    const row = mail("1");
    let finish!: (results: MailActionResult[]) => void;
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise<MailActionResult[]>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce([{ id: row.id, status: "applied" }]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    actions.enqueue("markRead", [row], false);
    await tick();
    expect(actions.project([row], folders)[0].unread).toBe(false);
    actions.enqueue("markUnread", [row], false);
    expect(actions.project([{ ...row, unread: false }], folders)[0].unread).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    finish([{ id: row.id, status: "applied" }]);
    await tick();
    expect(send.mock.calls.map(([action]) => action)).toEqual(["markRead", "markUnread"]);
    actions.observe([row], folders, accounts, performance.now() + 1);
    expect(actions.project([{ ...row, unread: false }], folders, accounts, () => 0)[0].unread).toBe(true);
    expect(actions.project([{ ...row, unread: false }], folders)[0].unread).toBe(false);
  });

  it("cancels only the chosen message in an unsent bulk move and reports partial failures", async () => {
    const [one, two, three] = ["1", "2", "3"].map((id) => mail(id));
    const send = vi.fn().mockResolvedValue([
      { id: two.id, status: "applied", nextId: "a|archive|20" },
      { id: three.id, status: "failed", error: "Rejected" },
    ]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    actions.enqueue("archive", [one, two, three], true);
    actions.enqueue("unarchive", [actions.project([one, two, three], folders)[0]], false);
    actions.flush();
    await tick();
    expect(send.mock.calls).toEqual([["archive", [two.id, three.id]]]);
    expect(actions.project([one, two, three], folders).map((row) => [row.subject, row.folder]))
      .toEqual(expect.arrayContaining([["1", "inbox"], ["2", "archive"], ["3", "inbox"]]));
    expect(actions.events[0]).toMatchObject({ detail: "3 — Rejected", retry: expect.any(Function) });
  });

  it("uses the destination ID for a move requested while another move is in flight", async () => {
    const row = mail("1");
    let finish!: (results: MailActionResult[]) => void;
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise<MailActionResult[]>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce([{ id: "a|archive|20", status: "applied", nextId: "a|inbox|30" }]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    actions.enqueue("archive", [row], false);
    await tick();
    actions.enqueue("unarchive", actions.project([row], folders), false);
    finish([{ id: row.id, status: "applied", nextId: "a|archive|20" }]);
    await tick();
    expect(send.mock.calls).toEqual([["archive", [row.id]], ["unarchive", ["a|archive|20"]]]);
  });

  it("keeps pending pin and read changes separate from incoming flags", async () => {
    const row = mail("1");
    const send = vi.fn().mockResolvedValue([{ id: row.id, status: "applied" }]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    actions.enqueue("pin", [row], false);
    await tick();
    expect(actions.project([{ ...row, unread: false }], folders)[0]).toMatchObject({ pinned: true, unread: false });
    const pinned = { ...row, id: "a|pinned|1", folder: "pinned" as const, pinned: true };
    actions.enqueue("unpin", [pinned], false);
    expect(actions.project([pinned], new Set(["pinned"]))).toEqual([]);
    await tick();
    expect(send.mock.calls).toEqual([["pin", [row.id]], ["unpin", [row.id]]]);
  });

  it("verifies an ambiguous move before allowing an explicit retry", async () => {
    const row = mail("1", "trash");
    const send = vi.fn()
      .mockResolvedValueOnce([{ id: row.id, status: "unknown", error: "Timed out" }])
      .mockResolvedValueOnce([{ id: row.id, status: "applied", nextId: "a|inbox|20" }]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    actions.enqueue("unarchive", [row], false);
    await tick();
    expect(actions.events[0].retry).toBeUndefined();
    actions.observe([row], folders, accounts, performance.now() + 1);
    const retry = actions.events[0].retry;
    expect(retry).toBeTypeOf("function");
    expect(send).toHaveBeenCalledTimes(1);
    retry?.();
    retry?.();
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("reports a rule moving a message back, without sending another move", async () => {
    const row = mail("1", "trash");
    const inbox = { ...row, id: "a|inbox|20", folder: "inbox" as const };
    const trash = { ...row, id: "a|trash|30" };
    const send = vi.fn().mockResolvedValue([{ id: row.id, status: "applied", nextId: inbox.id }]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    actions.enqueue("unarchive", [row], false);
    await tick();
    actions.observe([inbox], folders, accounts, performance.now() + 1);
    actions.observe([trash], folders, accounts, performance.now() + 1);
    expect(actions.project([trash], folders)[0].folder).toBe("trash");
    expect(actions.events[0].title).toBe("Server changed the message folder");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("reportEvent", () => {
  it("puts a failure in the notifications list, newest first, and asks the window to redraw", () => {
    const update = vi.fn();
    const retry = vi.fn();
    const actions = new MailActions(vi.fn(), update, vi.fn());
    actions.reportEvent("Could not unsubscribe from News", "The sender did not answer in time.", retry);
    actions.reportEvent("Could not unsubscribe from Deals", "The sender refused the request (status 403).");
    expect(update).toHaveBeenCalledTimes(2);
    expect(actions.events.map((event) => event.title)).toEqual([
      "Could not unsubscribe from Deals",
      "Could not unsubscribe from News",
    ]);
    expect(actions.events[1]).toMatchObject({ detail: "The sender did not answer in time.", retry });
  });
});

describe("taking a batch back", () => {
  it("cancels a move that has not been sent yet", async () => {
    const row = mail("1");
    const send = vi.fn();
    const actions = new MailActions(send, vi.fn(), vi.fn());
    const { batch } = actions.enqueue("archive", [row], true);
    expect(actions.canRevert(batch)).toBe(true);
    expect(actions.revert(batch)).toBe(true);
    actions.flush();
    await tick();
    expect(send).not.toHaveBeenCalled();
    expect(actions.canRevert(batch)).toBe(false);
  });

  it("moves a message back from where the server put it once the move went through", async () => {
    const row = mail("1");
    const send = vi.fn()
      .mockResolvedValueOnce([{ id: row.id, status: "applied", nextId: "a|archive|20" }])
      .mockResolvedValueOnce([{ id: "a|archive|20", status: "applied", nextId: "a|inbox|30" }]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    const { batch } = actions.enqueue("archive", [row], false);
    await tick();
    expect(actions.revert(batch)).toBe(true);
    await tick();
    expect(send.mock.calls).toEqual([["archive", [row.id]], ["unarchive", ["a|archive|20"]]]);
  });

  it("puts a message back in the folder it came from, not always the inbox", async () => {
    const row = mail("1", "trash");
    const send = vi.fn()
      .mockResolvedValueOnce([{ id: row.id, status: "applied", nextId: "a|archive|20" }])
      .mockResolvedValueOnce([{ id: "a|archive|20", status: "applied", nextId: "a|trash|30" }]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    const { batch } = actions.enqueue("archive", [row], false);
    await tick();
    actions.revert(batch);
    await tick();
    expect(send.mock.calls[1]).toEqual(["trash", ["a|archive|20"]]);
  });

  it("undoes a read change only for the messages it changed", async () => {
    const unread = mail("1");
    const read = { ...mail("2"), unread: false };
    const send = vi.fn().mockResolvedValue([
      { id: unread.id, status: "applied" },
      { id: read.id, status: "applied" },
    ]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    const { batch } = actions.enqueue("markRead", [unread, read], false);
    await tick();
    actions.revert(batch);
    await tick();
    expect(send.mock.calls[1]).toEqual(["markUnread", [unread.id]]);
  });

  it("has nothing to take back for a permanent delete", () => {
    const row = mail("1");
    const actions = new MailActions(vi.fn().mockResolvedValue([{ id: row.id, status: "applied" }]), vi.fn(), vi.fn());
    const { batch } = actions.enqueue("deleteForever", [row], false);
    expect(actions.canRevert(batch)).toBe(false);
    expect(actions.revert(batch)).toBe(false);
  });
});

describe("commands asked for by something other than a click (the CLI)", () => {
  it("says who asked in the Log, and only for that batch", async () => {
    const recorded = vi.spyOn(await import("./events"), "recordAction").mockImplementation(() => undefined);
    try {
      const [one, two] = [mail("1"), mail("2")];
      const send = vi.fn(async (_action: string, ids: string[]) => ids.map((id) => ({ id, status: "applied" as const })));
      const actions = new MailActions(send, vi.fn(), vi.fn());
      actions.enqueue("markRead", [one], false, undefined, undefined, "CLI");
      actions.enqueue("pin", [two], false);
      await tick();
      await tick();
      const titles = recorded.mock.calls.map((call) => call[1]);
      expect(titles).toContain("Marked as read a message via CLI");
      expect(titles).toContain("Pinned a message");
    } finally {
      recorded.mockRestore();
    }
  });
});

const applyAll = () => vi.fn(async (_action: string, ids: string[]) => ids.map((id) => ({ id, status: "applied" as const })));

describe("whenSettled", () => {
  it("resolves applied once the server answered every message of the batch", async () => {
    const row = mail("1");
    let finish!: (results: MailActionResult[]) => void;
    const send = vi.fn(() => new Promise<MailActionResult[]>((resolve) => { finish = resolve; }));
    const actions = new MailActions(send, vi.fn(), vi.fn());
    const { batch } = actions.enqueue("archive", [row], false);
    const settled = actions.whenSettled(batch, 1000);
    let done: string | null = null;
    void settled.then((value) => { done = value; });
    await tick();
    expect(done).toBeNull();
    finish([{ id: row.id, status: "applied", nextId: "a|archive|9" }]);
    expect(await settled).toBe("applied");
  });

  it("resolves failed when the server refused a message, and the Log has the reason", async () => {
    const row = mail("1");
    const send = vi.fn().mockResolvedValue([{ id: row.id, status: "failed", error: "Rejected" }]);
    const actions = new MailActions(send, vi.fn(), vi.fn());
    const { batch } = actions.enqueue("trash", [row], false);
    expect(await actions.whenSettled(batch, 1000)).toBe("failed");
    expect(actions.events[0]).toMatchObject({ detail: "1 — Rejected" });
  });

  it("resolves undone when the batch was cancelled before it was sent", async () => {
    const row = mail("1");
    const actions = new MailActions(applyAll(), vi.fn(), vi.fn());
    const { batch } = actions.enqueue("archive", [row], true);
    const settled = actions.whenSettled(batch, 1000);
    actions.revert(batch);
    expect(await settled).toBe("undone");
  });

  it("gives up after the time asked for while the batch is still waiting", async () => {
    vi.useFakeTimers();
    try {
      const actions = new MailActions(applyAll(), vi.fn(), vi.fn());
      const { batch } = actions.enqueue("archive", [mail("1")], true);
      const settled = actions.whenSettled(batch, 500);
      await vi.advanceTimersByTimeAsync(500);
      expect(await settled).toBe("timeout");
      actions.flush();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("messages no list holds (old search results)", () => {
  it("reports the change at once and waits for no list to confirm it", async () => {
    const row = { ...mail("old"), unlisted: true };
    const applied = vi.fn();
    const send = vi.fn().mockResolvedValue([{ id: row.id, status: "applied", nextId: "a|archive|9" }]);
    const actions = new MailActions(send, vi.fn(), vi.fn(), applied);

    actions.enqueue("archive", [row], false);
    await tick();

    expect(applied).toHaveBeenCalledWith(row, expect.objectContaining({ id: "a|archive|9", folder: "archive" }));
    expect(actions.verification().size).toBe(0);
  });
});
