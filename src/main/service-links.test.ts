import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeMessageId } from "@shared/ids";
import type { MailFolder, MessageSummary } from "@shared/types";

vi.mock("./events", () => ({ reportError: () => undefined, reportWarning: () => undefined, recordAction: () => undefined, recordInfo: () => undefined }));

import type { Categorizer } from "./categorizer";
import { MailSearch } from "./mail-search";
import { RowStore } from "./row-store";
import { MailService } from "./service";
import { AccountStore } from "./store";
import { ThreadLinks } from "./thread-links";

const plain = {
  isEncryptionAvailable: () => true,
  encryptString: (text: string) => Buffer.from(text, "utf8"),
  decryptString: (data: Buffer) => data.toString("utf8"),
};

const row = (nativeId: string, threadId: string, folder: MailFolder = "inbox", subject = `Message ${nativeId}`): MessageSummary => ({
  id: makeMessageId({ accountId: "a", folder, nativeId }),
  accountId: "a",
  folder,
  threadId,
  from: { name: "Ann", email: "ann@example.com" },
  to: [],
  subject,
  snippet: "",
  date: `2026-11-0${nativeId}T10:00:00.000Z`,
  unread: false,
  pinned: false,
  answered: false,
  hasAttachments: false,
  categoryId: null,
  signal: "person",
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-service-links-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The original conversation t1, a reply that arrived under another thread id (t2) and one of the user's own in Sent. */
function setup() {
  const rows = new RowStore(null, plain);
  rows.put("a", "inbox", [row("1", "t1", "inbox", "Boiler repair"), row("2", "t2", "inbox", "Re: Boiler repair"), row("4", "t9", "inbox", "Unrelated")]);
  rows.put("a", "sent", [row("3", "t2", "sent", "Re: Boiler repair")]);
  const links = new ThreadLinks();
  const categorizer = {
    label: (messages: MessageSummary[]) => messages,
    apply: (messages: MessageSummary[]) => messages,
    adoptHandPicked: vi.fn(() => null),
    releaseAdopted: vi.fn(),
    dropAccount: vi.fn(),
  } as unknown as Categorizer;
  const accounts = new AccountStore(join(dir, "accounts.json"));
  const service = new MailService(accounts, {}, async () => undefined, categorizer, rows, undefined, undefined, undefined, undefined, links);
  return { service, rows, links, categorizer, accounts };
}

const threads = (found: readonly MessageSummary[]) => found.map((item) => [item.id.split("|")[2], item.threadId, item.linkedFrom]);

describe("merged conversations in the service", () => {
  it("opens a conversation with every message of every thread joined to it, from either end", async () => {
    const { service } = setup();
    service.mergeThreads({ accountId: "a", main: "t1", joining: ["t2"] });

    const fromMain = await service.conversation(row("1", "t1").id);
    const fromJoined = await service.conversation(row("2", "t2").id);

    const expected = [
      ["1", "t1", undefined],
      ["2", "t1", "t2"],
      ["3", "t1", "t2"],
    ];
    expect(threads(fromMain).sort()).toEqual(expected);
    expect(threads(fromJoined).sort()).toEqual(expected);
  });

  it("opens the conversation of a message listed as pinned, which is stored in the Inbox", async () => {
    const { service } = setup();
    const pinnedId = makeMessageId({ accountId: "a", folder: "pinned", nativeId: "4" });
    expect(threads(await service.conversation(pinnedId))).toEqual([["4", "t9", undefined]]);
  });

  it("opens the two conversations apart again after a split, and after taking the merge back", async () => {
    const { service } = setup();
    const merged = service.mergeThreads({ accountId: "a", main: "t1", joining: ["t2"] })!;

    service.splitThreads({ accountId: "a", main: "t1" });
    expect(threads(await service.conversation(row("1", "t1").id))).toEqual([["1", "t1", undefined]]);
    expect(threads(await service.conversation(row("2", "t2").id)).sort()).toEqual([["2", "t2", undefined], ["3", "t2", undefined]]);

    service.mergeThreads({ accountId: "a", main: "t1", joining: ["t2"] });
    service.revertThreadLinks(merged);
    expect(threads(await service.conversation(row("1", "t1").id))).toEqual([["1", "t1", undefined]]);
  });

  it("leaves the stored rows with the thread id the server gave", async () => {
    const { service, rows } = setup();
    service.mergeThreads({ accountId: "a", main: "t1", joining: ["t2"] });
    expect(rows.row("a", "inbox", "2")?.threadId).toBe("t2");
    expect(rows.row("a", "inbox", "2")?.linkedFrom).toBeUndefined();
  });

  it("counts a merged conversation once for a sort", async () => {
    const { service } = setup();
    service.mergeThreads({ accountId: "a", main: "t1", joining: ["t2"] });
    const sorted = await service.sortRows("a", "inbox", { kind: "recent", count: 10 });
    expect(new Set(sorted.map((item) => item.threadId))).toEqual(new Set(["t1", "t9"]));
  });

  it("copies a hand-picked category to the main conversation, and tells the sorter to give it back on undo", () => {
    const { service, categorizer } = setup();
    vi.mocked(categorizer.adoptHandPicked).mockReturnValueOnce({ key: "a:t1", categoryId: "news" });

    const change = service.mergeThreads({ accountId: "a", main: "t1", joining: ["t2"] });

    expect(categorizer.adoptHandPicked).toHaveBeenCalledWith("a:t1", ["a:t2"]);
    expect(change?.adopted).toEqual({ key: "a:t1", categoryId: "news" });
    service.revertThreadLinks(change!);
    expect(categorizer.releaseAdopted).toHaveBeenCalledWith({ key: "a:t1", categoryId: "news" });
  });

  it("forgets the links of a removed account", async () => {
    const { service, links, accounts } = setup();
    // The account file needs the keychain, which a test does not have.
    vi.spyOn(accounts, "remove").mockImplementation(() => undefined);
    service.mergeThreads({ accountId: "a", main: "t1", joining: ["t2"] });
    await service.removeAccount("a");
    expect(links.empty).toBe(true);
  });

  it("brings the rest of a merged conversation along with a search result", async () => {
    const { rows, links } = setup();
    links.merge("a", "t1", ["t2"]);

    const found = await new MailSearch(rows, undefined, links).search({
      query: "repair",
      folders: ["inbox"],
      accounts: [{ id: "a", name: "a" }],
    });
    // The Inbox matches are the original and the reply; the reply the user sent from Sent belongs to the same conversation.
    expect(found.messages.map((item) => item.id.split("|")[2]).sort()).toEqual(["1", "2"]);
    expect(found.related.map((item) => item.id.split("|")[2])).toEqual(["3"]);

    const apart = await new MailSearch(rows).search({ query: "Boiler repair", folders: ["inbox"], accounts: [{ id: "a", name: "a" }] });
    expect(apart.related.map((item) => item.id.split("|")[2]).sort()).toEqual(["3"]);
  });
});
