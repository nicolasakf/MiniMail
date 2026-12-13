import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAIL_WINDOW } from "@shared/mail-window";
import type { MessageSummary } from "@shared/types";

import { BodyStore } from "./body-store";
import type { Cipher } from "./category-store";
import { MailSearch } from "./mail-search";
import { RowStore } from "./row-store";

vi.mock("./events", () => ({ reportError: () => undefined }));

const row = (id: number, extra: Partial<MessageSummary> = {}): MessageSummary => ({
  id: `acc1|inbox|${id}`,
  accountId: "acc1",
  folder: "inbox",
  threadId: `t${id}`,
  from: { name: "Ann", email: "ann@example.com" },
  to: [],
  subject: `Message ${id}`,
  snippet: "hello",
  date: new Date(Date.UTC(2020, 0, 1) + id * 60_000).toISOString(),
  unread: false,
  pinned: false,
  answered: false,
  hasAttachments: false,
  categoryId: null,
  signal: "person",
  ...extra,
});

const cipher: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`sealed:${plain}`, "utf8").reverse(),
  decryptString: (data) => Buffer.from(data).reverse().toString("utf8").slice("sealed:".length),
};

let dir: string;
let opened: BodyStore[] = [];

function launch(): { bodies: BodyStore; rows: RowStore } {
  const bodies = new BodyStore(join(dir, "mail.sqlite"), cipher);
  opened.push(bodies);
  return { bodies, rows: new RowStore(bodies.database(), cipher) };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-rows-"));
});

afterEach(() => {
  for (const bodies of opened) bodies.close();
  opened = [];
  rmSync(dir, { recursive: true, force: true });
});

describe("RowStore", () => {
  it("pairs tab text only with current IMAP numbering or a matching Graph id and announces saves", () => {
    const { rows, bodies } = launch();
    bodies.onSaved = vi.fn();
    const body = { cc: [], replyTo: null, references: [], text: "paid", html: null, invitation: null,
      attachments: [], inline: [], messageId: "bill" };
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1)] });
    bodies.put("acc1", "inbox", "1", "6", body);
    expect(bodies.forTab(row(1))).toBeUndefined();
    bodies.put("acc1", "inbox", "1", "7", body);
    expect(bodies.forTab(row(1))?.text).toBe("paid");
    expect(bodies.forTab(row(1, { internetId: "other" }))).toBeUndefined();
    bodies.put("acc1", "inbox", "graph", "", body);
    expect(bodies.forTab(row(2, { id: "acc1|inbox|graph" }))?.text).toBe("paid");
    expect(bodies.onSaved).toHaveBeenCalledTimes(3);
  });

  it("reads a folder's rows by date, for paging back through them", async () => {
    const { rows } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1), row(2), row(3)] });
    const at = (id: number) => Date.parse(row(id).date);

    const again = launch().rows;
    expect(again.dates("acc1", "inbox", at(3), 5)).toEqual([at(2), at(1)]);
    expect((await again.between("acc1", "inbox", at(1), at(3))).map((found) => found.subject)).toEqual(["Message 2", "Message 1"]);
  });

  it("keeps every row and loads only the newest ones", () => {
    const { rows } = launch();
    const many = Array.from({ length: MAIL_WINDOW + 400 }, (_, index) => row(index + 1));
    rows.save("acc1", "inbox", { uidValidity: "7", messages: many });

    const again = launch().rows;
    expect(again.index("acc1", "inbox")).toHaveLength(MAIL_WINDOW + 400);
    const loaded = again.load("acc1", "inbox")!;
    expect(loaded.messages).toHaveLength(MAIL_WINDOW + 100);
    expect(loaded.messages[0].subject).toBe(`Message ${MAIL_WINDOW + 400}`);
    expect(again.row("acc1", "inbox", "1")?.subject).toBe("Message 1");
  });

  it("keeps rows a later save does not mention, and forgets the ones removed", () => {
    const { rows } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1), row(2)] });
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(3)] });
    rows.remove("acc1", "inbox", ["2"]);
    expect(launch().rows.index("acc1", "inbox").map((entry) => entry.nativeId).sort()).toEqual(["1", "3"]);
  });

  it("remembers how far the history was downloaded, across saves of the list", () => {
    const { rows } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1)] });
    rows.setMark("acc1", "inbox", { complete: true, top: "9" });
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(2)] });
    expect(launch().rows.mark("acc1", "inbox")).toEqual({ complete: true, top: "9" });
  });

  it("never writes sender or subject to disk in the clear", () => {
    const { rows, bodies } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1, { subject: "Secret merger plans" })] });
    bodies.compact();
    const onDisk = readFileSync(join(dir, "mail.sqlite")).toString("latin1");
    expect(onDisk).not.toContain("Secret merger plans");
    expect(onDisk).not.toContain("ann@example.com");
  });

  it("visits every row of the folders asked, however old, without needing them loaded", async () => {
    launch().rows.save("acc1", "inbox", { uidValidity: "7", messages: Array.from({ length: MAIL_WINDOW + 400 }, (_, index) => row(index + 1)) });
    const seen: string[] = [];
    await launch().rows.scan(["acc1"], ["inbox", "sent"], (message) => seen.push(message.id));
    expect(seen).toHaveLength(MAIL_WINDOW + 400);
  });

  it("forgets a removed account and does not take its data back afterwards", () => {
    const { rows } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1)] });
    rows.dropAccount("acc1");
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(2)] });
    expect(launch().rows.load("acc1", "inbox")).toBeUndefined();
  });

  it("upgrades a version 1 file, keeping its saved text", () => {
    const path = join(dir, "mail.sqlite");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
    old.exec(
      "CREATE TABLE bodies (account TEXT NOT NULL, folder TEXT NOT NULL, native TEXT NOT NULL, scope TEXT NOT NULL, size INTEGER NOT NULL, saved INTEGER NOT NULL, accessed INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (account, folder, native, scope)) WITHOUT ROWID",
    );
    old.exec("INSERT INTO meta VALUES ('version', '1')");
    old.prepare("INSERT INTO bodies VALUES ('acc1', 'inbox', '1', '7', 1, 1, 1, ?)").run(Buffer.from("x"));
    old.close();

    const { rows, bodies } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1)] });

    expect(bodies.entries()).toHaveLength(1);
    expect(launch().rows.load("acc1", "inbox")?.messages).toHaveLength(1);
  });
});

describe("rows without a preview", () => {
  it("lists them newest first, and notices one written after a folder had none", async () => {
    const first = launch().rows;
    first.put("acc1", "inbox", [row(1, { partial: true, snippet: "" }), row(2), row(3, { partial: true, snippet: "" })]);
    const { rows } = launch();
    expect(await rows.partial("acc1", "inbox")).toEqual(["3", "1"]);

    rows.put("acc1", "inbox", [row(1), row(3)]);
    expect(await rows.partial("acc1", "inbox")).toEqual([]);
    expect(await rows.partial("acc1", "inbox")).toEqual([]);
    rows.put("acc1", "inbox", [row(4, { partial: true, snippet: "" })]);
    expect(await rows.partial("acc1", "inbox")).toEqual(["4"]);
  });
});

describe("a stored conversation", () => {
  it("brings every stored message of the thread in the folders asked for, after a restart too", async () => {
    const first = launch().rows;
    const sent = (id: number) => row(id, { id: `acc1|sent|${id}`, folder: "sent", threadId: "plans" });
    first.put("acc1", "inbox", [row(1, { threadId: "plans" }), row(2)]);
    first.put("acc1", "sent", [sent(3)]);
    first.put("acc1", "trash", [row(4, { id: "acc1|trash|4", folder: "trash", threadId: "plans" })]);

    const { rows } = launch();
    const ids = async () => (await rows.conversation("acc1", "plans", ["inbox", "sent"])).map((found) => found.id).sort();
    expect(await ids()).toEqual(["acc1|inbox|1", "acc1|sent|3"]);

    // What is stored or removed afterwards is followed.
    rows.put("acc1", "sent", [sent(5)]);
    rows.remove("acc1", "inbox", ["1"]);
    expect(await ids()).toEqual(["acc1|sent|3", "acc1|sent|5"]);
    expect(await rows.conversation("acc2", "plans", ["sent"])).toEqual([]);
  });
});

describe("MailSearch", () => {
  const scope = { folders: ["inbox"] as const, accounts: [{ id: "acc1", name: "work@example.com" }] };

  it("finds old mail beyond the list window, with the rest of its conversation", async () => {
    const { rows, bodies } = launch();
    const many = Array.from({ length: MAIL_WINDOW + 400 }, (_, index) => row(index + 1));
    many[0] = row(1, { subject: "Boiler invoice", threadId: "boiler" });
    rows.save("acc1", "inbox", { uidValidity: "7", messages: many });
    rows.save("acc1", "sent", {
      uidValidity: "7",
      messages: [row(9, { id: "acc1|sent|9", folder: "sent", subject: "Re: heating", threadId: "boiler" })],
    });

    const found = await new MailSearch(rows, bodies).search({ ...scope, query: "boiler" });

    expect(found.messages.map((message) => message.subject)).toEqual(["Boiler invoice"]);
    expect(found.related.map((message) => message.subject)).toEqual(["Re: heating"]);
  });

  it("matches words in the saved text", async () => {
    const { rows, bodies } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1), row(2)] });
    bodies.put("acc1", "inbox", "2", "7", {
      cc: [], replyTo: null, messageId: null, references: [], html: "<p>Tracking code ZX99</p>", text: null, attachments: [], invitation: null, inline: [],
    });
    const search = new MailSearch(rows, bodies);
    await search.indexText();

    expect((await search.search({ ...scope, query: "zx99" })).messages.map((message) => message.id)).toEqual(["acc1|inbox|2"]);
  });

  it("filters by category over every stored row when it is given the categories", async () => {
    const { rows } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1), row(2)] });
    const categories = {
      label: (found: readonly MessageSummary[]) => found.map((message) => ({ ...message, categoryId: message.id.endsWith("|1") ? "w" : null })),
      name: (id: string) => (id === "w" ? "Work" : ""),
    };
    const search = new MailSearch(rows);
    expect((await search.search({ ...scope, categories, query: "category:work" })).messages.map((message) => message.id)).toEqual(["acc1|inbox|1"]);
    expect((await search.search({ ...scope, categories, query: "category:none" })).messages.map((message) => message.id)).toEqual(["acc1|inbox|2"]);
  });

  it("leaves category and priority filters to the page", async () => {
    const { rows } = launch();
    rows.save("acc1", "inbox", { uidValidity: "7", messages: [row(1)] });
    const found = await new MailSearch(rows).search({ ...scope, query: "category:work is:priority" });
    expect(found.messages).toHaveLength(1);
  });
});
