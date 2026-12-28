import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handlePageRequest, type PageDeps } from "@/lib/cli-page";
import { MailActions, undoRef } from "@/lib/mail-actions";
import { undoStack } from "@/lib/undo-stack";
import { CLI_COMMANDS, DEFAULT_CLI_SETTINGS, SYNC_CHANGE_MAX } from "@shared/cli";
import { makeMessageId } from "@shared/ids";
import { DEFAULT_NOTIFICATION_SETTINGS } from "@shared/notifications";
import { matchesSearch, parseSearch } from "@shared/search-query";
import { MOVE_DESTINATION } from "@shared/threads";
import type { Account, MailAction, MailActionResult, MailFolder, MessageDetail, MessageSummary } from "@shared/types";

import { scopeOf } from "../main/mail-search";
import { askThroughPage } from "../main/cli/ask";
import { abortableSleep, handleCliRequest, UndoRefs, type CliContext } from "../main/cli/commands";
import { CliJobs } from "../main/cli/jobs";
import { cliPaths, installLauncher } from "../main/cli/launcher";
import { CliOutbox } from "../main/cli/outbox";
import { PageBridge } from "../main/cli/page-bridge";
import { CliServer } from "../main/cli/server";

vi.mock("../main/events", () => ({ reportError: vi.fn(), wasReported: () => false }));
vi.mock("@/lib/api", () => ({ api: {} }));

const exec = promisify(execFile);
const noop = () => undefined;
function unexpected(): never {
  throw new Error("This operation has no synthetic implementation.");
}

const account: Account = {
  id: "fixture", provider: "imap", auth: "password", hue: 0,
  email: "mailbox@example.test", displayName: "Test mailbox",
};

function message(native: string, folder: MailFolder, subject: string, date: string): MessageDetail {
  return {
    id: makeMessageId({ accountId: account.id, folder, nativeId: native }),
    accountId: account.id, folder, threadId: native, internetId: `<${native}@example.test>`,
    from: { name: "Test sender", email: "sender@example.test" },
    to: [{ name: account.displayName, email: account.email }],
    subject, snippet: "Fictional mail for the CLI tests", date,
    unread: true, pinned: false, answered: false, hasAttachments: false, signal: "person", categoryId: null,
    cc: [], replyTo: null, messageId: null, references: [], html: null, text: "Synthetic message body", attachments: [],
  };
}

const inbox = message("1", "inbox", "Move this message", "2025-01-15T10:00:00.000Z");
const old = message("2", "archive", "Old archived message", "2012-03-01T10:00:00.000Z");
const sent = message("3", "sent", "Recorded in Sent", "2024-01-15T10:00:00.000Z");
const spam = message("4", "spam", "Disposable spam", "2025-01-14T10:00:00.000Z");

function syntheticMailbox() {
  const rows = new Map<string, MessageDetail>();
  const seed = (...messages: MessageDetail[]) => {
    for (const row of messages) rows.set(row.id, row);
  };
  seed(inbox, old, sent, spam);

  const inFolders = (folders: MailFolder[], accountIds?: string[]) =>
    [...rows.values()].filter((row) => folders.includes(row.folder) && (!accountIds || accountIds.includes(row.accountId)))
      .sort((a, b) => b.date.localeCompare(a.date));

  let nextId = 1000;
  const apply = vi.fn(async (action: MailAction, ids: string[]): Promise<MailActionResult[]> => ids.map((id) => {
    const row = rows.get(id);
    if (!row) return { id, status: "failed", error: "Synthetic message is gone" };
    if (action === "deleteForever") {
      if (row.folder !== "trash" && row.folder !== "spam") {
        return { id, status: "failed", error: "Synthetic provider only deletes from Trash or Spam" };
      }
      rows.delete(id);
      return { id, status: "applied" };
    }
    const folder = MOVE_DESTINATION[action];
    if (folder) {
      // Like IMAP, a move returns a different native ID in the destination.
      const moved = makeMessageId({ accountId: row.accountId, folder, nativeId: String(++nextId) });
      rows.delete(id);
      rows.set(moved, { ...row, id: moved, folder });
      return { id, status: "applied", nextId: moved };
    }
    if (action === "markRead" || action === "markUnread") rows.set(id, { ...row, unread: action === "markUnread" });
    else if (action === "pin" || action === "unpin") rows.set(id, { ...row, pinned: action === "pin" });
    return { id, status: "applied" };
  }));

  const actions = new MailActions(apply, noop, noop);
  const ask = vi.fn<PageDeps["ask"]>().mockResolvedValue("reject");
  const page: PageDeps = {
    perform: (action, ids, source, { via }) => {
      const wanted = new Set(ids);
      const { batch, count } = actions.enqueue(action, source.filter((row) => wanted.has(row.id)), false, undefined, undefined, via);
      const ref = actions.canRevert(batch) ? undoRef(batch) : undefined;
      if (ref) undoStack.push({ ref, label: action, logged: true, run: () => { actions.revert(batch); } });
      return { batch, count, ref };
    },
    settle: (batch, timeoutMs) => actions.whenSettled(batch, timeoutMs),
    ask,
    withdraw: noop,
    assignCategory: unexpected,
    saveCategories: unexpected,
    notifySettings: () => DEFAULT_NOTIFICATION_SETTINGS,
    updateNotify: unexpected,
    applyAiRequest: unexpected,
    links: { notifySettings: () => DEFAULT_NOTIFICATION_SETTINGS, updateNotify: unexpected, changed: noop },
    unsubscribe: unexpected,
    accounts: () => [account],
    signedBody: async () => null,
    draftText: { normalize: unexpected, plain: unexpected },
    attachmentContent: unexpected,
    drafts: { list: () => [], save: unexpected, restore: unexpected, remove: unexpected, trashServer: unexpected, newId: unexpected },
  };
  const bridge = new PageBridge({
    ensurePage: unexpected,
    send: (id, request) => {
      void handlePageRequest(request, page).then(
        (result) => bridge.reply({ id, ok: true, result }),
        (error: Error) => bridge.reply({ id, ok: false, error: error.message }),
      );
      return true;
    },
  });
  bridge.pageReady();

  const openConversation = vi.fn();
  const openView = vi.fn((title: string, _conversations: string[]) => title);
  const settings = { ...DEFAULT_CLI_SETTINGS, enabled: true, ask: { ...DEFAULT_CLI_SETTINGS.ask, delete: "ask" as const } };
  const ctx: CliContext = {
    settings: () => settings,
    undos: new UndoRefs(),
    outbox: new CliOutbox(),
    jobs: new CliJobs(),
    record: noop,
    now: Date.now,
    sleep: abortableSleep,
    backend: {
      version: "0.0.0-test",
      accounts: page.accounts,
      list: async ({ folder, accountIds, limit }) => ({ messages: inFolders([folder], accountIds).slice(0, limit), errors: [] }),
      storedIn: async ({ folders, accountIds }) => {
        const messages = inFolders(folders, accountIds);
        return { messages, scope: scopeOf(messages) };
      },
      searchStored: async ({ query, folders, accountIds }) => {
        const all = inFolders(folders, accountIds);
        const parsed = parseSearch(query);
        const lookups = {
          accountNames: () => account.email,
          categoryName: () => "",
          textOf: (row: MessageSummary) => `${row.subject} ${row.snippet} ${rows.get(row.id)?.text ?? ""}`.toLowerCase(),
        };
        return { messages: all.filter((row) => matchesSearch(row, parsed, lookups)), scope: scopeOf(all) };
      },
      olderMail: () => ({ enabled: true, downloading: false }),
      get: async (ids) => ids.flatMap((id) => rows.get(id) ?? []),
      rows: async (ids) => ids.flatMap((id) => rows.get(id) ?? []),
      openConversation,
      openView,
      page: (request, timeoutMs) => bridge.request(request, timeoutMs),
      confirm: askThroughPage({ page: bridge, announce: noop, expired: noop }),
      carriesCode: async () => false,
      codeOf: async () => null,
      isPriority: () => false,
      snoozedUntil: () => null,
      categories: () => [],
      contacts: async () => [],
      settings: unexpected,
      lists: unexpected,
      attachment: unexpected,
      saveFile: unexpected,
      conversation: unexpected,
      savedDrafts: unexpected,
      draftVersions: unexpected,
      send: unexpected,
      changeSettings: unexpected,
      respond: unexpected,
      notify: unexpected,
    },
  };
  return { ctx, seed, apply, ask, openConversation, openView };
}

describe("CLI against a synthetic mailbox", () => {
  let root: string;
  let launcher: string;
  let server: CliServer | undefined;
  let fixture: ReturnType<typeof syntheticMailbox>;

  beforeEach(async () => {
    server = undefined;
    root = await mkdtemp(join(tmpdir(), "mm-workflow-"));
    const paths = cliPaths(root);
    launcher = paths.launcher;
    fixture = syntheticMailbox();
    installLauncher(paths, { executable: process.execPath, appBundle: null });
    server = new CliServer({
      socketPath: paths.socket,
      enabled: () => true,
      handle: (request, signal) => handleCliRequest(request, fixture.ctx, signal),
    });
    await server.start();
  });

  afterEach(async () => {
    try {
      await server?.stop();
    } finally {
      undoStack.clear();
      await rm(root, { recursive: true, force: true });
    }
  });

  const run = (...args: string[]) => exec(launcher, args, { env: {} });
  const json = async (...args: string[]) => JSON.parse((await run(...args)).stdout);
  const list = (folder: MailFolder) => json("list", folder, "--fields", "subject,unread,pinned");

  it.each(CLI_COMMANDS.filter(({ id }) => id !== "help").map(({ id, usage }) => [id, usage] as const))("serves help for %s over the socket", async (id, usage) => {
    const { stdout } = await run(...id.split(" "), "--help");
    expect(stdout).toContain(`minimail ${usage}`);
  });

  it("lists every registered command in help over the socket", async () => {
    const { stdout } = await run("help", "--help");
    const entries = stdout.split("\n").filter((line) => /^  \S/.test(line)).map((line) => line.trim());
    for (const command of CLI_COMMANDS) {
      expect(entries.some((entry) => entry === command.usage || entry.startsWith(`${command.usage}   (`)), command.id).toBe(true);
    }
  });

  it.each([old, sent])("dispatches open for $folder mail found in stored search", async (row) => {
    const matches = await json("search", `subject:${row.subject.split(" ")[0]}`, "--folder", row.folder);
    expect(matches).toMatchObject({
      coverage: { oldest: row.date },
      messages: [expect.objectContaining({ id: row.id, subject: row.subject })],
    });
    expect(await json("open", matches.messages[0].id)).toMatchObject({ opened: true, id: row.id });
    expect(fixture.openConversation).toHaveBeenCalledWith({
      accountId: row.accountId, threadId: row.threadId, folder: row.folder, messageId: row.id,
    });
  });

  it("opens a temporary list of the conversations named, and answers with counts only", async () => {
    expect(await json("view", inbox.id, old.id, "--title", "To click through")).toEqual({
      opened: true,
      title: "To click through",
      conversations: 2,
      messages: 2,
    });
    expect(fixture.openView).toHaveBeenCalledWith("To click through", [`${inbox.accountId}:${inbox.threadId}`, `${old.accountId}:${old.threadId}`]);
  });

  it("changes read and pin flags and reads them back through the CLI", async () => {
    for (const [command, want] of [
      ["mark-read", { unread: false }],
      ["mark-unread", { unread: true }],
      ["pin", { pinned: true }],
      ["unpin", { pinned: false }],
    ] as const) {
      expect(await json(command, inbox.id)).toMatchObject({ outcome: "applied", count: 1 });
      expect((await list("inbox")).messages).toEqual([expect.objectContaining({ id: inbox.id, ...want })]);
    }
  });

  it("previews Archive, moves by search, returns a new ID and undoes by ref", async () => {
    const query = ["--search", "subject:Move", "--folder", "inbox"];
    expect(await json("archive", ...query, "--dry-run")).toMatchObject({ dryRun: true, matches: 1 });
    expect(fixture.apply).not.toHaveBeenCalled();
    expect((await list("inbox")).messages).toEqual([expect.objectContaining({ id: inbox.id })]);

    const archived = await json("archive", ...query);
    expect(archived).toMatchObject({ outcome: "applied", count: 1, ref: expect.any(String) });
    expect((await list("inbox")).total).toBe(0);
    const moved = (await list("archive")).messages.find((row: { subject: string }) => row.subject === inbox.subject);
    expect(moved.id).not.toBe(inbox.id);
    expect(await json("undo", archived.ref)).toMatchObject({ undone: true });
    const restored = (await list("inbox")).messages;
    expect(restored).toEqual([expect.objectContaining({ subject: inbox.subject })]);
    expect(restored[0].id).not.toBe(moved.id);
    expect((await list("archive")).messages).toEqual([expect.objectContaining({ id: old.id })]);
  });

  it("reports a synthetic provider refusal and leaves mail in its original folder", async () => {
    fixture.apply.mockResolvedValueOnce([{ id: inbox.id, status: "failed", error: "Synthetic move refused" }]);
    await expect(run("archive", inbox.id)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("The server refused it") });
    expect((await list("inbox")).messages).toEqual([expect.objectContaining({ id: inbox.id })]);
    expect((await list("archive")).messages).toEqual([expect.objectContaining({ id: old.id })]);
  });

  it("moves mail to Trash and restores it with the Inbox command", async () => {
    expect(await json("trash", inbox.id)).toMatchObject({ outcome: "applied", count: 1 });
    const [trashed] = (await list("trash")).messages;
    expect(trashed).toMatchObject({ subject: inbox.subject });
    expect(await json("inbox", trashed.id)).toMatchObject({ outcome: "applied", count: 1 });
    expect((await list("trash")).total).toBe(0);
    expect((await list("inbox")).messages).toEqual([expect.objectContaining({ subject: inbox.subject })]);
  });

  it("previews, rejects and approves permanent deletion from Trash", async () => {
    await expect(run("delete", inbox.id)).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("Trash or Spam") });
    expect(fixture.ask).not.toHaveBeenCalled();
    await json("trash", inbox.id);
    const [trashed] = (await list("trash")).messages;
    expect(await json("delete", trashed.id, "--dry-run")).toMatchObject({ matches: 1, dryRun: true });
    expect(fixture.ask).not.toHaveBeenCalled();

    await expect(run("delete", trashed.id)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("The person said no") });
    expect(fixture.ask).toHaveBeenCalledWith(expect.objectContaining({ action: "delete", count: 1 }), expect.any(Number));
    expect((await list("trash")).messages).toEqual([expect.objectContaining({ id: trashed.id })]);
    expect(fixture.apply).not.toHaveBeenCalledWith("deleteForever", expect.anything());

    fixture.ask.mockResolvedValueOnce("once");
    const deleted = await json("delete", trashed.id);
    expect(deleted).toMatchObject({ outcome: "applied", count: 1 });
    expect(deleted).not.toHaveProperty("ref");
    expect((await list("trash")).total).toBe(0);
    expect((await list("spam")).messages).toEqual([expect.objectContaining({ id: spam.id })]);
    expect(await json("show", trashed.id)).toMatchObject({ messages: [], missing: [trashed.id] });
  });

  it("moves mail to Spam and permanently deletes only the matching synthetic row", async () => {
    await json("spam", inbox.id);
    fixture.ask.mockResolvedValueOnce("once");
    expect(await json("delete", "--search", "subject:Move", "--folder", "spam")).toMatchObject({ outcome: "applied", count: 1 });
    expect((await list("spam")).messages).toEqual([expect.objectContaining({ id: spam.id })]);
  });

  it("runs a bulk Archive as a job and restores the batch with one undo", async () => {
    const count = SYNC_CHANGE_MAX + 1;
    fixture.seed(...Array.from({ length: count }, (_, index) => message(`bulk-${index}`, "inbox", "Bulk fixture", inbox.date)));
    const query = ["--search", "subject:Bulk", "--folder", "inbox"];
    expect(await json("archive", ...query, "--dry-run")).toMatchObject({ matches: count, runsAsJob: true });
    expect(fixture.apply).not.toHaveBeenCalled();

    const result = await json("archive", ...query);
    const done = await json("jobs", result.job, "--wait");
    expect(done).toMatchObject({ running: 0, timedOut: false, jobs: [{ status: "done", count, ref: expect.any(String) }] });
    expect((await list("inbox")).total).toBe(1);
    expect(await json("undo", done.jobs[0].ref)).toMatchObject({ undone: true });
    expect((await list("inbox")).total).toBe(count + 1);
    expect((await list("archive")).total).toBe(1);
  });
});
