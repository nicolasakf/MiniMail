import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reported = vi.hoisted(() => [] as string[]);
vi.mock("./events", () => ({ reportError: (_area: string, title: string) => void reported.push(title) }));

import { BodyStore } from "./body-store";
import { CategoryStore, type Cipher } from "./category-store";
import { ClassificationTable } from "./classification-table";

const cipher: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`sealed:${plain}`, "utf8").reverse(),
  decryptString: (data) => Buffer.from(data).reverse().toString("utf8").slice("sealed:".length),
};
const noKeychain: Cipher = { ...cipher, isEncryptionAvailable: () => false };

let dir: string;
let file: string;
let opened: BodyStore[] = [];

function launch(using: Cipher = cipher): { store: CategoryStore; database: BodyStore } {
  const database = new BodyStore(join(dir, "mail.sqlite"), cipher);
  opened.push(database);
  return { database, store: new CategoryStore(file, new ClassificationTable(database.database(), using)) };
}

const saved = (): { version: number; classifications: unknown; categories: { id: string }[] } => JSON.parse(readFileSync(file, "utf8"));

/** `categories.json` as version 1 wrote it, with the answers inside. */
const versionOne = (classifications: Record<string, unknown>): void =>
  writeFileSync(
    file,
    JSON.stringify({ version: 1, categories: [{ id: "x", name: "Mine", criteria: "My own mail.", hue: 40 }], offered: ["ads", "receipts"], classifications }),
  );

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-categories-"));
  file = join(dir, "categories.json");
  reported.length = 0;
});

afterEach(() => {
  for (const database of opened) database.close();
  opened = [];
  rmSync(dir, { recursive: true, force: true });
});

describe("classifications in the mail database", () => {
  it("takes the answers of a version 1 file into the database, all of them", () => {
    const many = Object.fromEntries(Array.from({ length: 5200 }, (_, index) => [`acc:t${index}`, { categoryId: "x", probability: 1, at: index }]));
    versionOne({ ...many, "acc:m:<id@bank.example>": { categoryId: null, probability: 1, at: 1, manual: true } });

    launch();

    expect(saved()).toMatchObject({ version: 1 });
    expect(saved().classifications).toEqual({});
    const { store } = launch();
    expect(store.categories().map((category) => category.id)).toContain("x");
    expect(store.classification("acc:t0")).toEqual({ categoryId: "x", probability: 1, at: 0 });
    expect(store.classification("acc:t5199")).toBeDefined();
    expect(store.classification("acc:m:<id@bank.example>")).toEqual({ categoryId: null, probability: 1, at: 1, manual: true });
  });

  it("writes neither the thread id nor the answer in the clear", () => {
    const { store, database } = launch();
    store.setClassification("acc:m:<id@bank.example>", { categoryId: "secretcategory", probability: 1, at: 1 });
    database.compact();
    const onDisk = readFileSync(join(dir, "mail.sqlite")).toString("latin1");
    expect(onDisk).not.toContain("bank.example");
    expect(onDisk).not.toContain("secretcategory");
  });

  it("keeps the answers in the file while there is no keychain, and moves them later", () => {
    versionOne({ "acc:t1": { categoryId: "x", probability: 1, at: 1 } });

    const without = launch(noKeychain).store;
    expect(without.classification("acc:t1")?.categoryId).toBe("x");
    without.setCategories(without.categories());
    expect(saved()).toMatchObject({ version: 1, classifications: { "acc:t1": { categoryId: "x" } } });

    expect(launch().store.classification("acc:t1")?.categoryId).toBe("x");
    expect(saved().classifications).toEqual({});
  });

  it("moves what an older MiniMail wrote into the file again, without replacing a choice made by hand", () => {
    const { store } = launch();
    store.setClassification("acc:hand", { categoryId: "x", probability: 1, at: 1, manual: true });
    versionOne({ "acc:hand": { categoryId: null, probability: 1, at: 2 }, "acc:new": { categoryId: "x", probability: 1, at: 2 } });

    const again = launch().store;
    expect(again.classification("acc:hand")).toMatchObject({ categoryId: "x", manual: true });
    expect(again.classification("acc:new")?.categoryId).toBe("x");
  });

  it("leaves a file from a newer version untouched", () => {
    const newer = JSON.stringify({ version: 2, categories: [] });
    writeFileSync(file, newer);
    const { store } = launch();
    expect(() => store.setCategories(store.categories())).toThrow(/newer|reads up to/i);
    expect(readFileSync(file, "utf8")).toBe(newer);
    expect(reported.length).toBeGreaterThan(0);
  });

  it("changes the stored answers when categories are removed or sorting starts over", () => {
    const { store } = launch();
    store.setClassification("acc:auto", { categoryId: "gone", probability: 1, at: 1 });
    store.setClassification("acc:hand", { categoryId: "gone", probability: 1, at: 1, manual: true });
    store.setClassification("acc:kept", { categoryId: "x", probability: 1, at: 1, manual: true });
    const ids = new Set(["x"]);

    expect(launch().store.countNotIn(ids)).toBe(2);
    store.dropManualNotIn(ids);
    expect(store.classification("acc:hand")).toBeUndefined();
    expect(store.moveNotInToNone(ids, 9)).toBe(1);
    expect(store.classification("acc:auto")).toEqual({ categoryId: null, probability: 1, at: 9 });
    store.clearClassifications();
    expect(store.classification("acc:auto")).toBeUndefined();
    expect(launch().store.classification("acc:kept")?.categoryId).toBe("x");
  });

  it("forgets a removed account and takes no late answer for it", () => {
    const { store } = launch();
    store.setClassification("a:t", { categoryId: "x", probability: 1, at: 1 });
    store.setClassification("b:t", { categoryId: "x", probability: 1, at: 1 });
    store.dropAccount("a");
    store.setClassification("a:late", { categoryId: "x", probability: 1, at: 1 });

    const again = launch().store;
    expect(again.classification("a:t")).toBeUndefined();
    expect(again.classification("a:late")).toBeUndefined();
    expect(again.classification("b:t")).toBeDefined();
  });

  it("adds its table to a version 2 database", () => {
    const path = join(dir, "mail.sqlite");
    launch().database.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE classifications");
    old.exec("DROP TABLE logos");
    old.exec("UPDATE meta SET value = '2' WHERE key = 'version'");
    old.close();

    launch().store.setClassification("a:t", { categoryId: "x", probability: 1, at: 1 });
    expect(launch().store.classification("a:t")?.categoryId).toBe("x");
    expect(reported).toEqual([]);
  });
});
