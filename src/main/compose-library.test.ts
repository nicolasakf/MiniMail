import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Cipher } from "./category-store";
import { ComposeLibraryStore } from "./compose-library";

const cipher: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(`sealed:${text}`),
  decryptString: (data) => data.toString().slice("sealed:".length),
};

const signature = { id: "work", name: "Work", html: "<p>Ana</p>" };
const NOT_ON_REPLIES = { replies: false, forwards: false };
/** What older files held: a signature of one account. */
const ofAccount = { ...signature, accountId: "a" };

let folder: string;
let path: string;
const write = (value: unknown) => writeFileSync(path, cipher.encryptString(JSON.stringify(value)).toString("base64"));
const onDisk = () => JSON.parse(cipher.decryptString(Buffer.from(readFileSync(path, "utf8"), "base64"))) as unknown;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "compose-library-"));
  path = join(folder, "compose-library.json");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("ComposeLibraryStore", () => {
  it("starts empty", () => {
    expect(new ComposeLibraryStore(path, cipher).get()).toEqual({ signatures: [], defaults: {}, addTo: NOT_ON_REPLIES });
  });

  it("reads a file of version 1 with its signatures for every account and no default", () => {
    write({ signatures: [ofAccount] });
    expect(new ComposeLibraryStore(path, cipher).get()).toEqual({ signatures: [signature], defaults: {}, addTo: NOT_ON_REPLIES });
  });

  it("reads a file of version 2 keeping the defaults it chose", () => {
    write({ version: 2, signatures: [ofAccount], defaults: { a: "work" } });
    expect(new ComposeLibraryStore(path, cipher).get()).toEqual({ signatures: [signature], defaults: { a: "work" }, addTo: NOT_ON_REPLIES });
  });

  it("reads a file of version 3 with replies and forwards left without a signature", () => {
    write({ version: 3, signatures: [signature], defaults: { a: "work" } });
    expect(new ComposeLibraryStore(path, cipher).get()).toEqual({ signatures: [signature], defaults: { a: "work" }, addTo: NOT_ON_REPLIES });
  });

  it("saves the defaults with the version", () => {
    write({ signatures: [ofAccount] });
    const store = new ComposeLibraryStore(path, cipher);
    store.set({ signatures: [signature], defaults: { a: "work" }, addTo: NOT_ON_REPLIES });
    expect(onDisk()).toEqual({ version: 4, signatures: [signature], defaults: { a: "work" }, addTo: NOT_ON_REPLIES });
    expect(store.get().defaults).toEqual({ a: "work" });
  });

  it("does not write over a file of a newer version", () => {
    const newer = { version: 5, signatures: [signature], defaults: {}, more: true };
    write(newer);
    const store = new ComposeLibraryStore(path, cipher);
    expect(() => store.set({ signatures: [], defaults: {}, addTo: NOT_ON_REPLIES })).toThrow("newer version");
    expect(onDisk()).toEqual(newer);
  });
});
