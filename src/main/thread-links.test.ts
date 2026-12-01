import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reported = vi.hoisted(() => [] as string[]);
vi.mock("./events", () => ({ reportError: (_area: string, title: string) => void reported.push(title) }));

import { BodyStore } from "./body-store";
import type { Cipher } from "./category-store";
import { ThreadLinkTable } from "./thread-link-table";
import { ThreadLinks } from "./thread-links";

const cipher: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`sealed:${plain}`, "utf8").reverse(),
  decryptString: (data) => Buffer.from(data).reverse().toString("utf8").slice("sealed:".length),
};

const row = (accountId: string, threadId: string) => ({ accountId, threadId });

let dir: string;
let opened: BodyStore[] = [];

/** Links kept in a real file, as the app keeps them. */
function launch(): ThreadLinks {
  const database = new BodyStore(join(dir, "mail.sqlite"), cipher);
  opened.push(database);
  return new ThreadLinks(new ThreadLinkTable(database.database(), cipher));
}

function quit(): void {
  for (const database of opened) database.close();
  opened = [];
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-links-"));
  reported.length = 0;
});

afterEach(() => {
  quit();
  rmSync(dir, { recursive: true, force: true });
});

describe("ThreadLinks", () => {
  it("answers the same rows while nothing is merged", () => {
    const links = new ThreadLinks();
    const rows = [row("a", "t1")];
    expect(links.relink(rows)).toBe(rows);
    expect(links.resolve("a", "t1")).toBe("t1");
    expect(links.key(row("a", "t1"))).toBe("a:t1");
  });

  it("shows a joined conversation under the main one and remembers the thread id the server gave", () => {
    const links = new ThreadLinks();
    links.merge("a", "t1", ["t2"]);

    const [first, second, other] = links.relink([row("a", "t1"), row("a", "t2"), row("a", "t3")]);
    expect(first).toEqual(row("a", "t1"));
    expect(second).toEqual({ accountId: "a", threadId: "t1", linkedFrom: "t2" });
    expect(other).toEqual(row("a", "t3"));
    expect(links.key(row("a", "t2"))).toBe("a:t1");
    expect(links.threadsOf("a", "t2")).toEqual(["t1", "t2"]);
  });

  it("changes nothing when applied twice, and never reaches into another account", () => {
    const links = new ThreadLinks();
    links.merge("a", "t1", ["t2"]);
    const once = links.relink([row("a", "t2"), row("b", "t2")]);
    expect(links.relink(once)).toEqual(once);
    expect(once[1]).toEqual(row("b", "t2"));
  });

  it("keeps the links flat: merging a merged conversation brings its members along", () => {
    const links = new ThreadLinks();
    links.merge("a", "t2", ["t3"]);
    const change = links.merge("a", "t1", ["t2"]);

    expect(links.resolve("a", "t3")).toBe("t1");
    expect(links.threadsOf("a", "t1").sort()).toEqual(["t1", "t2", "t3"]);
    expect(change?.before).toEqual([{ accountId: "a", thread: "t3", main: "t2" }]);
    expect(links.entries("a").every((entry) => entry.main === "t1")).toBe(true);
  });

  it("names a merged conversation by any of its ids, and ignores a merge that changes nothing", () => {
    const links = new ThreadLinks();
    links.merge("a", "t1", ["t2"]);
    expect(links.merge("a", "t2", ["t1"])).toBeNull();
    expect(links.merge("a", "t1", ["t1", "t2"])).toBeNull();
    links.merge("a", "t2", ["t3"]);
    expect(links.threadsOf("a", "t1").sort()).toEqual(["t1", "t2", "t3"]);
  });

  it("splits one conversation off, or all of them", () => {
    const links = new ThreadLinks();
    links.merge("a", "t1", ["t2", "t3"]);

    links.split("a", "t1", ["t3"]);
    expect(links.resolve("a", "t3")).toBe("t3");
    expect(links.resolve("a", "t2")).toBe("t1");
    expect(links.split("a", "t1", ["t9"])).toBeNull();

    links.split("a", "t1");
    expect(links.resolve("a", "t2")).toBe("t2");
    expect(links.empty).toBe(true);
  });

  it("takes a merge back, including the members it moved to another main", () => {
    const links = new ThreadLinks();
    links.merge("a", "t2", ["t3"]);
    const change = links.merge("a", "t1", ["t2"])!;

    links.revert(change);
    expect(links.resolve("a", "t2")).toBe("t2");
    expect(links.resolve("a", "t3")).toBe("t2");
    expect(links.entries()).toEqual([{ accountId: "a", thread: "t3", main: "t2" }]);
  });

  it("takes a split back", () => {
    const links = new ThreadLinks();
    links.merge("a", "t1", ["t2"]);
    const change = links.split("a", "t1")!;
    expect(links.empty).toBe(true);

    links.revert(change);
    expect(links.resolve("a", "t2")).toBe("t1");
  });

  it("forgets the links of a removed account only", () => {
    const links = new ThreadLinks();
    links.merge("a", "t1", ["t2"]);
    links.merge("b", "t1", ["t2"]);
    links.dropAccount("a");
    expect(links.resolve("a", "t2")).toBe("t2");
    expect(links.resolve("b", "t2")).toBe("t1");
  });

  it("reads the links back after a restart, from the mail database", () => {
    const links = launch();
    links.merge("a", "t1", ["t2", "t3"]);
    links.split("a", "t1", ["t3"]);
    quit();

    const again = launch();
    expect(again.resolve("a", "t2")).toBe("t1");
    expect(again.resolve("a", "t3")).toBe("t3");
    expect(reported).toEqual([]);
  });

  it("writes no thread id in the clear: the key is a hash and the ids are encrypted", () => {
    launch().merge("a", "m:<secret-id@bank.example>", ["m:<other@bank.example>"]);
    quit();

    const bytes = readFileSync(join(dir, "mail.sqlite")).toString("latin1");
    expect(bytes).not.toContain("bank.example");
  });

  it("drops a row it cannot decrypt, reports it, and carries on", () => {
    launch().merge("a", "t1", ["t2"]);
    quit();
    const wrong: Cipher = { ...cipher, decryptString: () => { throw new Error("bad key"); } };
    const database = new BodyStore(join(dir, "mail.sqlite"), cipher);
    opened.push(database);

    const links = new ThreadLinks(new ThreadLinkTable(database.database(), wrong));
    expect(links.empty).toBe(true);
    expect(reported).toContain("A merged conversation could not be read; its conversations show apart again");
  });

  it("does not keep a change the table refused", () => {
    const table = new ThreadLinkTable();
    const links = new ThreadLinks(table);
    const refuse = vi.spyOn(table, "change").mockImplementation(() => {
      throw new Error("disk full");
    });

    expect(() => links.merge("a", "t1", ["t2"])).toThrow("disk full");
    expect(links.empty).toBe(true);

    refuse.mockRestore();
    const merged = links.merge("a", "t1", ["t2"])!;
    vi.spyOn(table, "change").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(() => links.split("a", "t1")).toThrow("disk full");
    expect(links.resolve("a", "t2")).toBe("t1");
    expect(() => links.revert(merged)).toThrow("disk full");
    expect(links.resolve("a", "t2")).toBe("t1");
  });

  it("keeps links in memory only, and says so, when there is no keychain", () => {
    const database = new BodyStore(join(dir, "mail.sqlite"), cipher);
    opened.push(database);
    const table = new ThreadLinkTable(database.database(), { ...cipher, isEncryptionAvailable: () => false });
    expect(table.persistent).toBe(false);
    new ThreadLinks(table).merge("a", "t1", ["t2"]);
    expect(new ThreadLinkTable(database.database(), cipher).all()).toEqual([]);
  });
});
