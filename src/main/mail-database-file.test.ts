import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reported = vi.hoisted(() => [] as string[]);
vi.mock("./events", () => ({ reportError: (_area: string, title: string) => void reported.push(title) }));

import { mailDatabasePath } from "./mail-database-file";

let dir: string;
const at = (name: string): string => join(dir, name);
const read = (path: string): unknown[] => {
  const db = new DatabaseSync(path);
  const found = db.prepare("SELECT value FROM kept").all().map((row) => (row as { value: string }).value);
  db.close();
  return found;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-rename-"));
  reported.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("mailDatabasePath", () => {
  it("renames the old file with what was still only in its write-ahead log", () => {
    // A copy taken while the database is open stands for one left behind by a crash.
    const db = new DatabaseSync(at("source.sqlite"));
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE kept (value TEXT); INSERT INTO kept VALUES ('latest')");
    copyFileSync(at("source.sqlite"), at("message-text.sqlite"));
    copyFileSync(at("source.sqlite-wal"), at("message-text.sqlite-wal"));
    db.close();

    expect(mailDatabasePath(dir)).toBe(at("mail.sqlite"));
    expect(read(at("mail.sqlite"))).toEqual(["latest"]);
    for (const suffix of ["", "-wal", "-shm"]) expect(existsSync(at(`message-text.sqlite${suffix}`))).toBe(false);
  });

  it("answers the new name when there is nothing to rename, and does not replace a file that has it", () => {
    expect(mailDatabasePath(dir)).toBe(at("mail.sqlite"));
    writeFileSync(at("mail.sqlite"), "new");
    writeFileSync(at("message-text.sqlite"), "old");
    expect(mailDatabasePath(dir)).toBe(at("mail.sqlite"));
    expect(existsSync(at("message-text.sqlite"))).toBe(true);
  });

  it("keeps using the old name when the file cannot be renamed", () => {
    writeFileSync(at("message-text.sqlite"), "not a database, long enough to be read as a header".repeat(5));
    expect(mailDatabasePath(dir)).toBe(at("message-text.sqlite"));
    expect(reported).toHaveLength(1);
  });
});
