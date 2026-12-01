import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MessageSummary } from "@shared/types";

import type { Cipher } from "./category-store";
import { BodyStore } from "./body-store";
import { importMailCache } from "./mail-cache";
import { RowStore } from "./row-store";

const row = (id: string, subject = "Quarterly numbers"): MessageSummary => ({
  id: `acc1|inbox|${id}`,
  accountId: "acc1",
  folder: "inbox",
  threadId: `t${id}`,
  from: { name: "Ann", email: "ann@example.com" },
  to: [],
  subject,
  snippet: "hello",
  date: "2026-11-01T10:00:00.000Z",
  unread: true,
  pinned: false,
  answered: false,
  hasAttachments: false,
  categoryId: null,
  signal: "person",
});

/** A reversible stand-in for the keychain that shows what passed through it. */
function fakeCipher(available = true): Cipher & { encrypted: number } {
  const cipher = {
    encrypted: 0,
    isEncryptionAvailable: () => available,
    encryptString(plain: string) {
      cipher.encrypted += 1;
      return Buffer.from(`sealed:${plain}`, "utf8").reverse();
    },
    decryptString(data: Buffer) {
      const text = Buffer.from(data).reverse().toString("utf8");
      if (!text.startsWith("sealed:")) throw new Error("bad key");
      return text.slice("sealed:".length);
    },
  };
  return cipher;
}

let dir: string;
let file: string;

let opened: BodyStore[] = [];

/** The row store as a launch opens it, over the file the saved text lives in. */
function launch(available = true): RowStore {
  const bodies = new BodyStore(join(dir, "mail.sqlite"), fakeCipher(available));
  opened.push(bodies);
  return new RowStore(bodies.database(), fakeCipher(available));
}

/** A `mail-cache.json` as an earlier version wrote it, sealed with the same stand-in keychain. */
function writeStored(version: number, rows: unknown[], extra: Record<string, unknown> = {}): void {
  const payload = { accounts: { acc1: { inbox: { uidValidity: "7", messages: rows, ...extra } } } };
  const data = fakeCipher().encryptString(JSON.stringify(payload)).toString("base64");
  writeFileSync(file, JSON.stringify({ version, data }));
}

function migrated(): RowStore {
  const rows = launch();
  importMailCache(file, fakeCipher(), rows);
  return rows;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-cache-"));
  file = join(dir, "mail-cache.json");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const bodies of opened) bodies.close();
  opened = [];
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("moving mail-cache.json into the row store", () => {
  it("keeps the rows of a version 1 file and only forgets what it saved wrongly", () => {
    writeStored(1, [{ ...row("1"), unsubscribe: null }, { ...row("2"), unsubscribe: null }]);

    const copy = migrated().load("acc1", "inbox");
    expect(copy?.uidValidity).toBe("7");
    expect(copy?.messages.map((message) => message.subject)).toEqual(["Quarterly numbers", "Quarterly numbers"]);
    // `undefined`, not `null`: the next list re-reads just these headers for the row.
    expect(copy?.messages.every((message) => message.unsubscribe === undefined)).toBe(true);
  });

  it("keeps the rows of a version 2 file, which has no change feed yet", () => {
    writeStored(2, [row("1"), row("2")]);

    const copy = migrated().load("acc1", "inbox");
    expect(copy?.messages.map((message) => message.id).sort()).toEqual(["acc1|inbox|1", "acc1|inbox|2"]);
    expect(copy?.delta).toBeUndefined();
  });

  it("keeps a version 3 file's change feed position and removes the file once its rows are saved", () => {
    const delta = { link: "https://graph.microsoft.com/v1.0/x?$deltatoken=abc", since: "2026-11-01T10:00:00Z", syncedAt: 1_700_000_000_000 };
    writeStored(3, [row("1")], { delta });

    migrated();

    expect(existsSync(file)).toBe(false);
    // Read again by a new launch: it is on disk, not just in memory.
    expect(launch().load("acc1", "inbox")?.delta).toEqual(delta);
    expect(launch().load("acc1", "inbox")?.messages).toHaveLength(1);
  });

  it("removes a file that cannot be read", () => {
    writeFileSync(file, "not json");
    expect(migrated().load("acc1", "inbox")).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it("leaves a file from a newer app alone", () => {
    writeStored(99, [row("1")]);
    const before = readFileSync(file, "utf8");

    expect(migrated().load("acc1", "inbox")).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("leaves the file for later when the keychain is unavailable", () => {
    writeStored(3, [row("1")]);
    importMailCache(file, fakeCipher(false), launch(false));
    expect(existsSync(file)).toBe(true);
  });
});
