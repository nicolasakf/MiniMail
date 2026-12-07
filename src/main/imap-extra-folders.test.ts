import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Account, MailFolder, MessageSummary } from "@shared/types";

interface Message {
  uid: number;
  flags: Set<string>;
  subject: string;
  /** Without one the message has no Message-ID, so its conversation is named after the message itself. */
  messageId?: string;
  date: Date;
}
interface Box {
  path: string;
  specialUse?: string;
  flags?: string[];
  uidValidity: bigint;
  uidNext: number;
  messages: Message[];
}

// An IMAP server with several mailboxes: each numbers its own messages, as real ones do.
const server = vi.hoisted(() => ({
  boxes: [] as Box[],
  capabilities: new Set<string>(),
  /** Changes made on the server, as `what path uids`. */
  changes: [] as string[],
  /** The mailboxes a preview was downloaded from, one per command. */
  previews: [] as string[],
  /** A mailbox that cannot be opened. */
  broken: undefined as string | undefined,
}));

vi.mock("imapflow", () => {
  const box = (path: string): Box => {
    const found = server.boxes.find((candidate) => candidate.path === path);
    if (!found) throw new Error(`Mailbox doesn't exist: ${path}`);
    return found;
  };
  class FakeImapFlow {
    usable = true;
    capabilities = server.capabilities;
    mailbox: { path: string; exists: number; uidValidity: bigint } | false = false;
    on() {
      return this;
    }
    async connect() {}
    async logout() {}
    close() {}
    async list() {
      return server.boxes.map(({ path, specialUse, flags }) => ({ path, delimiter: "/", specialUse, flags: new Set(flags ?? []) }));
    }
    async status(path: string) {
      const { messages, uidNext, uidValidity } = box(path);
      return { path, messages: messages.length, uidNext, uidValidity, unseen: messages.filter((m) => !m.flags.has("\\Seen")).length };
    }
    async getMailboxLock(path: string) {
      if (path === server.broken) throw new Error("NO [SERVERBUG] cannot select");
      this.mailbox = { path, exists: box(path).messages.length, uidValidity: box(path).uidValidity };
      return { release: () => undefined };
    }
    private get open(): Box {
      return box((this.mailbox as { path: string }).path);
    }
    async search(query: { flagged?: boolean; all?: boolean; uid?: string; header?: { "message-id": string } }) {
      const all = this.open.messages;
      if (query.flagged) return all.filter((m) => m.flags.has("\\Flagged")).map((m) => m.uid);
      if (query.header) return all.filter((m) => m.messageId === query.header!["message-id"]).map((m) => m.uid);
      if (query.uid) return all.map((m) => m.uid).filter((uid) => uid >= Number(query.uid!.split(":")[0]));
      return all.map((m) => m.uid);
    }
    async *fetch(range: string | number[], query: { source?: unknown; envelope?: boolean }) {
      const rows = Array.isArray(range)
        ? this.open.messages.filter((m) => range.includes(m.uid))
        : this.open.messages.slice(Number(range.split(":")[0]) - 1);
      if (query.source && rows.length) server.previews.push(this.open.path);
      for (const m of rows) {
        yield {
          uid: m.uid,
          flags: new Set(m.flags),
          ...(query.envelope
            ? {
                envelope: { from: [{ name: "AWS", address: "no-reply@example.com" }], to: [], subject: m.subject, messageId: m.messageId },
                internalDate: m.date,
                bodyStructure: { type: "text/plain" },
              }
            : {}),
          ...(query.source ? { source: Buffer.from(`Subject: ${m.subject}\r\n\r\nText of ${m.subject}`) } : {}),
          headers: Buffer.from("\r\n"),
        };
      }
    }
    async fetchOne(uid: string) {
      const found = this.open.messages.find((m) => m.uid === Number(uid));
      return found ? { uid: found.uid, bodyParts: new Map([["text", Buffer.from(`Text of ${found.subject}`)]]) } : false;
    }
    private changed(what: string, range: string): Message[] {
      server.changes.push(`${what} ${this.open.path} ${range}`);
      const uids = range.split(",").map(Number);
      return this.open.messages.filter((m) => uids.includes(m.uid));
    }
    async messageFlagsAdd(range: string, flags: string[]) {
      for (const m of this.changed(`+${flags}`, range)) flags.forEach((flag) => m.flags.add(flag));
      return true;
    }
    async messageFlagsRemove(range: string, flags: string[]) {
      for (const m of this.changed(`-${flags}`, range)) flags.forEach((flag) => m.flags.delete(flag));
      return true;
    }
    async messageMove(range: string, destination: string) {
      const moving = this.changed(`move:${destination}`, range);
      const from = this.open;
      const to = box(destination);
      from.messages = from.messages.filter((m) => !moving.includes(m));
      const uidMap = new Map<number, number>();
      for (const m of moving) {
        uidMap.set(m.uid, to.uidNext);
        to.messages.push({ ...m, uid: to.uidNext });
        to.uidNext += 1;
      }
      return { uidMap, uidValidity: to.uidValidity };
    }
    async messageDelete(range: string) {
      const going = this.changed("delete", range);
      this.open.messages = this.open.messages.filter((m) => !going.includes(m));
      return true;
    }
  }
  return { ImapFlow: FakeImapFlow };
});

import { BodyStore } from "./body-store";
import type { Cipher } from "./category-store";
import { MailSearch } from "./mail-search";
import { ImapProvider } from "./providers/imap";
import { extraMailboxes, mailboxKey, parseNativeId } from "./providers/imap-folders";
import { nativeIdOf } from "./providers/summary-cache";
import { RowStore } from "./row-store";

const account: Account = { id: "acc1", provider: "zoho", email: "me@example.com", displayName: "Me", auth: "password", hue: 210 };

const cipher: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, "utf8").reverse(),
  decryptString: (data) => Buffer.from(data).reverse().toString("utf8"),
};

let day = 0;
const message = (uid: number, subject: string, overrides: Partial<Message> = {}): Message => ({
  uid,
  flags: new Set(),
  subject,
  messageId: `<${subject.replace(/\W+/g, ".")}@example.com>`,
  date: new Date(Date.UTC(2026, 0, ++day)),
  ...overrides,
});
const mailbox = (path: string, messages: Message[], overrides: Partial<Box> = {}): Box => ({
  path,
  uidValidity: 1n,
  uidNext: Math.max(0, ...messages.map((m) => m.uid)) + 1,
  messages,
  ...overrides,
});
const boxed = (path: string) => server.boxes.find((candidate) => candidate.path === path)!;

let dir: string;
let texts: BodyStore;
let rows: RowStore;
let opened: ImapProvider[] = [];

/** A launch of the app: the same database, a new provider with nothing in memory. */
function launch(as: Account = account): ImapProvider {
  const provider = new ImapProvider(as, async () => ({ pass: "x" }), rows.forAccount(as.id), texts.forAccount(as.id));
  opened.push(provider);
  return provider;
}

/** A refresh that also waits for folders being downloaded for the first time. */
async function sync(provider: ImapProvider, folder: MailFolder = "inbox"): Promise<MessageSummary[]> {
  await provider.list(folder, 500);
  await provider.importsSettled();
  return provider.list(folder, 500);
}

const subjects = (found: readonly MessageSummary[]) => found.map((row) => row.subject).sort();
const stored = async (folder: MailFolder) => subjects(await rows.all(["acc1"], [folder]));
const bySubject = (found: readonly MessageSummary[], subject: string) => found.find((row) => row.subject === subject)!;
const idOf = (found: readonly MessageSummary[], subject: string) => nativeIdOf(bySubject(found, subject))!;
const search = async (query: string) =>
  subjects((await new MailSearch(rows, texts).search({ query, folders: ["inbox"], accounts: [{ id: "acc1", name: "me" }] })).messages);

const INBOX_SUBJECTS = ["AWS verification", "Hello", "Weekly digest"];

beforeEach(() => {
  day = 0;
  server.capabilities = new Set();
  server.changes = [];
  server.previews = [];
  server.broken = undefined;
  server.boxes = [
    // The same UID, 7, in three mailboxes.
    mailbox("INBOX", [message(7, "Hello")]),
    mailbox("Notifications", [message(7, "AWS verification")]),
    mailbox("Newsletters", [message(7, "Weekly digest")]),
    mailbox("Archive", [message(7, "Filed")], { specialUse: "\\Archive" }),
    mailbox("Trash", [message(7, "Binned")], { specialUse: "\\Trash" }),
    mailbox("Spam", [message(7, "Junked")], { specialUse: "\\Junk" }),
    mailbox("Sent", [], { specialUse: "\\Sent" }),
  ];
  dir = mkdtempSync(join(tmpdir(), "minimail-imap-folders-"));
  texts = new BodyStore(join(dir, "mail.sqlite"), cipher);
  rows = new RowStore(texts.database(), cipher);
});

afterEach(async () => {
  await Promise.all(opened.map((provider) => provider.close()));
  opened = [];
  texts.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("IMAP folders shown inside the Inbox", () => {
  it("lists and stores the mail of every other folder in the Inbox, and finds it in a search", async () => {
    const found = await sync(launch());

    expect(subjects(found)).toEqual(INBOX_SUBJECTS);
    expect(new Set(found.map((row) => row.id)).size).toBe(3);
    expect(new Set(found.map((row) => row.threadId)).size).toBe(3);
    expect(await stored("inbox")).toEqual(INBOX_SUBJECTS);
    expect(await search("verification")).toEqual(["AWS verification"]);
    expect(await search("digest")).toEqual(["Weekly digest"]);
    // Nothing moved on the server.
    expect(server.changes).toEqual([]);
  });

  it("keeps the folder, its numbering and the UID in the id", async () => {
    const found = await sync(launch());
    expect(idOf(found, "Hello")).toBe("7");
    expect(parseNativeId(idOf(found, "AWS verification"))).toEqual({ key: mailboxKey("Notifications"), uidValidity: "1", uid: 7 });
    expect(parseNativeId(idOf(found, "Weekly digest"))).toEqual({ key: mailboxKey("Newsletters"), uidValidity: "1", uid: 7 });
  });

  it("keeps apart messages with the same UID and no Message-ID", async () => {
    for (const path of ["INBOX", "Notifications", "Newsletters"]) delete boxed(path).messages[0]!.messageId;
    const found = await sync(launch());
    expect(new Set(found.map((row) => row.threadId)).size).toBe(3);
  });

  it("does not duplicate anything on later syncs, nor download it again, even after a relaunch", async () => {
    const provider = launch();
    await sync(provider);
    server.previews = [];

    expect(subjects(await sync(provider))).toEqual(INBOX_SUBJECTS);
    expect(subjects(await sync(launch()))).toEqual(INBOX_SUBJECTS);
    expect(await stored("inbox")).toEqual(INBOX_SUBJECTS);
    expect(server.previews).toEqual([]);
  });

  it("brings mail that arrives later in those folders", async () => {
    const provider = launch();
    await sync(provider);
    boxed("Notifications").messages.push(message(8, "Another code"));
    boxed("Notifications").uidNext = 9;

    expect(subjects(await sync(provider))).toEqual(["AWS verification", "Another code", "Hello", "Weekly digest"]);
  });

  it("does not wait for a folder's first download, and shows it afterwards", async () => {
    const provider = launch();
    const counts: (number | null)[] = [];
    provider.onImport = (progress) => counts.push(progress?.total ?? null);

    expect(subjects(await provider.list("inbox", 500))).toEqual(["Hello"]);
    await provider.importsSettled();
    expect(subjects(await provider.list("inbox", 500))).toEqual(INBOX_SUBJECTS);
    expect(counts).toContain(2);
    expect(counts.at(-1)).toBeNull();
  });

  it("keeps Archive, Trash and Spam in their own places", async () => {
    const provider = launch();
    await sync(provider);
    expect(subjects(await sync(provider, "archive"))).toEqual(["Filed"]);
    expect(subjects(await sync(provider, "trash"))).toEqual(["Binned"]);
    expect(subjects(await sync(provider, "spam"))).toEqual(["Junked"]);
    expect(await stored("inbox")).toEqual(INBOX_SUBJECTS);
  });

  it("includes subfolders, and shows a second Spam or Trash folder with the first", async () => {
    server.boxes.push(
      mailbox("Clients/Acme", [message(7, "From a subfolder")]),
      mailbox("Junk", [message(7, "More junk")]),
      mailbox("Deleted Messages", [message(7, "More binned")]),
      mailbox("Parent", [], { flags: ["\\Noselect"] }),
    );
    const provider = launch();
    expect(subjects(await sync(provider))).toEqual([...INBOX_SUBJECTS, "From a subfolder"].sort());
    expect(subjects(await sync(provider, "spam"))).toEqual(["Junked", "More junk"]);
    expect(subjects(await sync(provider, "trash"))).toEqual(["Binned", "More binned"]);
  });

  it("changes mail in the folder it is in", async () => {
    const provider = launch();
    const found = await sync(provider);
    const aws = idOf(found, "AWS verification");

    expect(await provider.act("markRead", "inbox", [aws])).toEqual([{ id: aws, status: "applied" }]);
    expect(server.changes).toEqual(["+\\Seen Notifications 7"]);
    expect(boxed("INBOX").messages[0]!.flags.size).toBe(0);
    expect(bySubject(await provider.list("inbox", 500), "AWS verification").unread).toBe(false);
  });

  it("archives from the folder it is in, and moving it back returns it there", async () => {
    const provider = launch();
    const found = await sync(provider);
    const aws = idOf(found, "AWS verification");

    const [archived] = await provider.act("archive", "inbox", [aws]);
    expect(archived).toMatchObject({ id: aws, status: "applied", nextId: "8" });
    expect(server.changes).toEqual(["move:Archive Notifications 7"]);
    expect(subjects(await sync(provider))).toEqual(["Hello", "Weekly digest"]);
    expect(subjects(await sync(provider, "archive"))).toEqual(["AWS verification", "Filed"]);

    const [back] = await provider.act("unarchive", "archive", ["8"]);
    expect(server.changes.at(-1)).toBe("move:Notifications Archive 8");
    expect(back).toMatchObject({ status: "applied", nextId: `${mailboxKey("Notifications")}.1.8` });
    expect(subjects(await sync(provider))).toEqual(INBOX_SUBJECTS);
    expect(await stored("inbox")).toEqual(INBOX_SUBJECTS);
  });

  it("acts on messages of several folders at once, each in its own", async () => {
    const provider = launch();
    const found = await sync(provider);
    const results = await provider.act("trash", "inbox", [idOf(found, "Hello"), idOf(found, "Weekly digest")]);

    expect(results.map((result) => result.status)).toEqual(["applied", "applied"]);
    expect(server.changes.sort()).toEqual(["move:Trash INBOX 7", "move:Trash Newsletters 7"]);
    expect(await stored("inbox")).toEqual(["AWS verification"]);
  });

  it("opens each message from its own folder, and keeps its text through an Inbox refresh", async () => {
    const provider = launch();
    const found = await sync(provider);
    const ids = [idOf(found, "Hello"), idOf(found, "AWS verification"), idOf(found, "Weekly digest")];

    const details = await provider.get("inbox", ids);
    expect(details.map((detail) => detail.text)).toEqual(["Text of Hello", "Text of AWS verification", "Text of Weekly digest"]);

    boxed("INBOX").uidValidity = 2n;
    const relaunched = launch();
    await sync(relaunched);
    server.broken = "Notifications";
    expect((await relaunched.get("inbox", [ids[1]!]))[0]?.text).toBe("Text of AWS verification");
  });

  it("shows starred mail of those folders in Pinned", async () => {
    const provider = launch();
    const found = await sync(provider);
    expect(await provider.list("pinned", 500)).toEqual([]);

    await provider.act("pin", "inbox", [idOf(found, "Weekly digest")]);
    expect(subjects(await provider.list("pinned", 500))).toEqual(["Weekly digest"]);
  });

  it("downloads the older mail of those folders too", async () => {
    boxed("Notifications").messages = [1, 2, 3].map((uid) => message(uid, `Notice ${uid}`));
    boxed("Notifications").uidNext = 4;
    const provider = launch();
    await provider.list("inbox", 1);
    await provider.importsSettled();
    rows.forAccount("acc1").remove!("inbox", [`${mailboxKey("Notifications")}.1.1`]);

    await provider.fillHistory("inbox", { keepGoing: () => true, progress: () => undefined });
    expect(await stored("inbox")).toEqual(["Hello", "Notice 1", "Notice 2", "Notice 3", "Weekly digest"]);
    expect(await provider.count("inbox")).toBe(5);
  });

  it("downloads a folder again when the server renumbered it, without keeping the old rows", async () => {
    const provider = launch();
    await sync(provider);
    boxed("Notifications").uidValidity = 2n;
    boxed("Notifications").messages = [message(7, "Renumbered")];

    await sync(provider);
    expect(subjects(await sync(provider))).toEqual(["Hello", "Renumbered", "Weekly digest"]);
    expect(await stored("inbox")).toEqual(["Hello", "Renumbered", "Weekly digest"]);
  });

  it("forgets the mail of a folder removed on the server", async () => {
    await sync(launch());
    server.boxes = server.boxes.filter((box) => box.path !== "Newsletters");

    expect(subjects(await sync(launch()))).toEqual(["AWS verification", "Hello"]);
    expect(await stored("inbox")).toEqual(["AWS verification", "Hello"]);
  });

  it("keeps showing the rest when one folder cannot be read", async () => {
    const provider = launch();
    await sync(provider);
    server.broken = "Notifications";
    boxed("Notifications").uidNext = 20;

    expect(subjects(await provider.list("inbox", 500))).toEqual(INBOX_SUBJECTS);
  });

  it("adds the folders to what an earlier version stored, without downloading the Inbox again", async () => {
    // As an earlier version left the database: only the Inbox's own mailbox, ids that are plain UIDs.
    const alone = server.boxes;
    server.boxes = [boxed("INBOX")];
    await launch().list("inbox", 500);
    server.boxes = alone;
    server.previews = [];

    expect(subjects(await sync(launch()))).toEqual(INBOX_SUBJECTS);
    expect(server.previews.sort()).toEqual(["Newsletters", "Notifications"]);
  });

  it("leaves Gmail's labels alone: its mail is already in the Inbox or in All Mail", async () => {
    const found = await sync(launch({ ...account, provider: "gmail" }));
    expect(subjects(found)).toEqual(["Hello"]);
  });
});

describe("extraMailboxes", () => {
  it("leaves out views of other mail and keeps folders that only share a word", () => {
    const found = extraMailboxes(
      [
        { path: "INBOX" },
        { path: "Everything", flags: new Set(["\\All"]) },
        { path: "Starred", flags: new Set(["\\Flagged"]) },
        { path: "Projects/Sent", delimiter: "/" },
        { path: "INBOX/Receipts", delimiter: "/" },
      ],
      new Set(["INBOX"]),
    );
    expect(found.map((box) => [box.path, box.folder])).toEqual([
      ["Projects/Sent", "inbox"],
      ["INBOX/Receipts", "inbox"],
    ]);
  });
});
