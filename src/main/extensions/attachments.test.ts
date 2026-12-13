import { DatabaseSync } from "node:sqlite";
import { deflateRawSync, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AttachmentInfo, MessageSummary } from "@shared/types";
import type { Cipher } from "../category-store";
import type { AttachmentFile, StoredBody } from "../providers/types";
import { isReadableAttachment, readExtensionAttachment, TabAttachments } from "./attachments";

const dbs: DatabaseSync[] = [];
const managers: TabAttachments[] = [];

afterEach(() => {
  for (const m of managers.splice(0)) m.stop();
  for (const db of dbs.splice(0)) db.close();
});

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE tab_attachments (
       account TEXT NOT NULL, message TEXT NOT NULL, attachment TEXT NOT NULL, data BLOB NOT NULL,
       PRIMARY KEY (account, message, attachment)
     ) WITHOUT ROWID`,
  );
  dbs.push(db);
  return db;
}

function makeCipher(): Cipher {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s).reverse(),
    decryptString: (b: Buffer) => Buffer.from(b).reverse().toString("utf8"),
  };
}

function makePdf(lines: string[], compressed = true): Buffer {
  const ops = [
    "BT",
    "/F1 12 Tf",
    "72 720 Td",
    ...lines.map((line, i) => `${i > 0 ? "0 -18 Td " : ""}(${line.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)")}) Tj`),
    "ET",
  ].join("\n");
  const raw = Buffer.from(ops, "latin1");
  const payload = compressed ? deflateSync(raw) : raw;
  const filter = compressed ? "/Filter /FlateDecode " : "";
  return Buffer.concat([
    Buffer.from(`%PDF-1.7\n1 0 obj\n<< ${filter}/Length ${payload.length} >>\nstream\n`, "latin1"),
    payload,
    Buffer.from("\nendstream\nendobj\ntrailer\n<< >>\n%%EOF\n", "latin1"),
  ]);
}

function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const packed = deflateRawSync(raw);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function makeMessage(id: string, accountId = "acc1"): MessageSummary {
  return {
    id, accountId, threadId: "t1", folder: "inbox",
    from: { name: "Billing", email: "billing@example.com" },
    to: [{ name: "Me", email: "me@example.com" }],
    subject: "Invoice attached", snippet: "See attached invoice.",
    date: "2026-12-12T10:00:00.000Z",
    unread: false, pinned: false, answered: false, hasAttachments: true,
    categoryId: null, signal: "notification",
  };
}

function makeBody(attachments: AttachmentInfo[]): StoredBody {
  return {
    cc: [], replyTo: null, messageId: "<m@example.com>", references: [],
    html: null, text: "See attached.", attachments, invitation: null, inline: [],
  };
}

describe("isReadableAttachment", () => {
  it("allows PDFs, Office docs, and safe text/CSV/HTML files", () => {
    expect(isReadableAttachment({ filename: "invoice.pdf", contentType: "application/pdf" })).toBe(true);
    expect(isReadableAttachment({ filename: "invoice.PDF", contentType: "application/octet-stream" })).toBe(true);
    expect(isReadableAttachment({ filename: "receipt", contentType: "application/pdf; name=receipt" })).toBe(true);
    expect(isReadableAttachment({ filename: "report.docx", contentType: "application/octet-stream" })).toBe(true);
    expect(isReadableAttachment({ filename: "budget.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })).toBe(true);
    expect(isReadableAttachment({ filename: "deck.pptx", contentType: "application/octet-stream" })).toBe(true);
    expect(isReadableAttachment({ filename: "export.csv", contentType: "text/csv; charset=utf-8" })).toBe(true);
    expect(isReadableAttachment({ filename: "notes.txt", contentType: "text/plain" })).toBe(true);
    expect(isReadableAttachment({ filename: "page.html", contentType: "text/html" })).toBe(true);
  });

  it("rejects images, media, generic zips, and scripts/executables", () => {
    expect(isReadableAttachment({ filename: "photo.png", contentType: "image/png" })).toBe(false);
    expect(isReadableAttachment({ filename: "photo.jpg", contentType: "image/jpeg" })).toBe(false);
    expect(isReadableAttachment({ filename: "logo.svg", contentType: "image/svg+xml" })).toBe(false);
    expect(isReadableAttachment({ filename: "clip.mp4", contentType: "video/mp4" })).toBe(false);
    expect(isReadableAttachment({ filename: "archive.zip", contentType: "application/zip" })).toBe(false);
    expect(isReadableAttachment({ filename: "run.sh", contentType: "text/plain" })).toBe(false);
    expect(isReadableAttachment({ filename: "script.py", contentType: "text/x-python" })).toBe(false);
    expect(isReadableAttachment({ filename: "app.js", contentType: "text/javascript" })).toBe(false);
    expect(isReadableAttachment({ filename: "installer.exe", contentType: "application/octet-stream" })).toBe(false);
    expect(isReadableAttachment({ filename: "blob.bin", contentType: "application/octet-stream" })).toBe(false);
  });
});

describe("readExtensionAttachment", () => {
  it("extracts PDF, Office, CSV, and text files", () => {
    const pdf = makePdf(["Acme Hosting Invoice", "Total: $24.00"]);
    expect(readExtensionAttachment({ filename: "invoice.pdf", contentType: "application/pdf", data: pdf })).toEqual({
      kind: "text",
      format: "PDF document",
      text: "Acme Hosting Invoice\nTotal: $24.00",
    });

    // Also detects PDF by magic header when filename/type are generic.
    expect(readExtensionAttachment({ filename: "attachment", contentType: "application/octet-stream", data: pdf })).toEqual({
      kind: "text",
      format: "PDF document",
      text: "Acme Hosting Invoice\nTotal: $24.00",
    });

    const docx = makeZip({ "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Contract Renewal</w:t></w:r></w:p></w:body></w:document>" });
    expect(readExtensionAttachment({ filename: "terms.docx", contentType: "application/octet-stream", data: docx })).toEqual({
      kind: "text",
      format: "Word document",
      text: "Contract Renewal",
    });

    expect(readExtensionAttachment({ filename: "items.csv", contentType: "text/csv; charset=utf-8", data: Buffer.from("item,price\nPro,19.99") })).toEqual({
      kind: "text",
      format: "Text file",
      text: "item,price\nPro,19.99",
    });
  });

  it("always rejects scripts and executables, even when disguised as a PDF", () => {
    expect(readExtensionAttachment({ filename: "evil.sh", contentType: "application/pdf", data: makePdf(["hi"]) })).toMatchObject({ kind: "program" });
    expect(readExtensionAttachment({ filename: "invoice.pdf", contentType: "application/pdf", data: Buffer.from("#!/bin/sh\nrm -rf /") })).toMatchObject({ kind: "program" });
    expect(readExtensionAttachment({ filename: "invoice.pdf", contentType: "application/pdf", data: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]) })).toMatchObject({ kind: "program" });
    expect(readExtensionAttachment({ filename: "run.py", contentType: "text/plain", data: Buffer.from("print(1)") })).toMatchObject({ kind: "program" });
  });
});

describe("TabAttachments: caching, screening, link masking, and background queue", () => {
  it("extracts PDF invoice, masks links, encrypts SQLite cache, and reloads across restarts", async () => {
    const db = makeDb();
    const cipher = makeCipher();
    const onSaved = vi.fn();
    const pdf = makePdf([
      "Acme Cloud Invoice #9001",
      "Total due: $19.99/month",
      "Pay online at https://billing.acme.example/pay?token=supersecret123",
    ]);
    const fetch = vi.fn(async (): Promise<AttachmentFile> => ({
      filename: "invoice.pdf",
      contentType: "application/pdf",
      data: pdf,
    }));

    const store = new TabAttachments({ db, cipher, fetch, ready: () => true, onSaved });
    managers.push(store);

    const row = makeMessage("acc1|inbox|1");
    const saved = makeBody([
      { id: "att-1", filename: "invoice.pdf", contentType: "application/pdf", size: pdf.length },
      { id: "att-2", filename: "logo.png", contentType: "image/png", size: 2048 },
    ]);

    // Before download: readable attachment is missing (text undefined), image is non-textual (text null).
    const before = store.inspect(row, saved, true);
    expect(before.hasCode).toBe(false);
    expect(before.attachments).toEqual([
      { id: "att-1", name: "invoice.pdf", contentType: "application/pdf", size: pdf.length },
      { id: "att-2", name: "logo.png", contentType: "image/png", size: 2048, text: null },
    ]);
    expect(before.missing).toEqual([
      { messageId: row.id, accountId: "acc1", attachmentId: "att-1", filename: "invoice.pdf", contentType: "application/pdf" },
    ]);

    store.schedule("tab-1", before.missing);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(1);

    // Raw SQLite payload must be encrypted and must never contain plaintext or secret link tokens.
    const rawRow = db.prepare("SELECT data FROM tab_attachments").get() as { data: Uint8Array };
    const rawStr = Buffer.from(rawRow.data).toString("utf8");
    expect(rawStr).not.toContain("Acme Cloud");
    expect(rawStr).not.toContain("supersecret123");

    // Verify masked text after download.
    const after = store.inspect(row, saved, true);
    expect(after.hasCode).toBe(false);
    expect(after.missing).toEqual([]);
    expect(after.attachments[0]!.text).toContain("Acme Cloud Invoice #9001");
    expect(after.attachments[0]!.text).toContain("$19.99/month");
    expect(after.attachments[0]!.text).toContain("[link billing.acme.example]");
    expect(after.attachments[0]!.text).not.toContain("supersecret123");

    // Simulate restart (fresh instance with empty memory cache) -> reads from encrypted SQLite without fetching again.
    const restarted = new TabAttachments({ db, cipher, fetch, ready: () => true, onSaved: vi.fn() });
    managers.push(restarted);
    const reloaded = restarted.inspect(row, saved, true);
    expect(reloaded.missing).toEqual([]);
    expect(reloaded.attachments[0]!.text).toBe(after.attachments[0]!.text);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("flags sign-in code in a PDF attachment with hasCode=true and never returns its text", async () => {
    const db = makeDb();
    const cipher = makeCipher();
    const onSaved = vi.fn();
    const codePdf = makePdf(["Your one-time verification code is 849201.", "Do not share this code."]);
    const fetch = vi.fn(async (): Promise<AttachmentFile> => ({
      filename: "security-code.pdf",
      contentType: "application/pdf",
      data: codePdf,
    }));

    const store = new TabAttachments({ db, cipher, fetch, ready: () => true, onSaved });
    managers.push(store);

    const row = makeMessage("acc1|inbox|2");
    const saved = makeBody([
      { id: "att-code", filename: "security-code.pdf", contentType: "application/pdf", size: codePdf.length },
      { id: "att-other", filename: "notes.txt", contentType: "text/plain", size: 50 },
    ]);

    const initial = store.inspect(row, saved, true);
    store.schedule("tab-1", [initial.missing[0]!]);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));

    // cached() reports hasCode: true and NEVER returns the code text.
    const cached = store.cached("acc1", row.id, "att-code");
    expect(cached).toEqual({ status: "text", text: "", hasCode: true });

    // inspect() sets hasCode: true, nulls all attachment text, and stops requesting remaining attachments.
    const inspected = store.inspect(row, saved, true);
    expect(inspected.hasCode).toBe(true);
    expect(inspected.missing).toEqual([]);
    expect(inspected.attachments.every((a) => a.text === null)).toBe(true);
    expect(JSON.stringify(inspected)).not.toContain("849201");

    // Raw decrypted SQLite row also never stores the code digits.
    const rawRow = db.prepare("SELECT data FROM tab_attachments").get() as { data: Uint8Array };
    expect(cipher.decryptString(Buffer.from(rawRow.data))).not.toContain("849201");

    // Metadata-only mode also surfaces hasCode: true without adding text fields.
    const metaOnly = store.inspect(row, saved, false);
    expect(metaOnly.hasCode).toBe(true);
    expect(metaOnly.missing).toEqual([]);
    expect("text" in metaOnly.attachments[0]!).toBe(false);
  });

  it("caches disguised scripts/executables as unreadable when downloaded", async () => {
    const db = makeDb();
    const cipher = makeCipher();
    const onSaved = vi.fn();
    const fetch = vi.fn(async (): Promise<AttachmentFile> => ({
      filename: "fake.pdf",
      contentType: "application/pdf",
      data: Buffer.from("#!/bin/sh\necho pwned"),
    }));
    const store = new TabAttachments({ db, cipher, fetch, ready: () => true, onSaved });
    managers.push(store);

    const row = makeMessage("acc1|inbox|20");
    const saved = makeBody([{ id: "att-prog", filename: "fake.pdf", contentType: "application/pdf", size: 20 }]);
    const before = store.inspect(row, saved, true);
    store.schedule("tab-1", before.missing);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));

    expect(store.cached("acc1", row.id, "att-prog")).toEqual({ status: "unreadable" });
    const after = store.inspect(row, saved, true);
    expect(after.missing).toEqual([]);
    expect(after.attachments[0]!.text).toBeNull();
  });

  it("supports metadata-only mode (includeText: false) without requesting downloads", async () => {
    const db = makeDb();
    const cipher = makeCipher();
    const fetch = vi.fn();
    const store = new TabAttachments({ db, cipher, fetch, ready: () => true, onSaved: vi.fn() });
    managers.push(store);

    const row = makeMessage("acc1|inbox|3");
    const saved = makeBody([
      { id: "att-1", filename: "invoice.pdf", contentType: "application/pdf", size: 1234 },
      { id: "att-2", filename: "photo.jpg", contentType: "image/jpeg", size: 5678 },
    ]);

    const meta = store.inspect(row, saved, false);
    expect(meta.hasCode).toBe(false);
    expect(meta.missing).toEqual([]);
    expect(meta.attachments).toEqual([
      { id: "att-1", name: "invoice.pdf", contentType: "application/pdf", size: 1234 },
      { id: "att-2", name: "photo.jpg", contentType: "image/jpeg", size: 5678 },
    ]);
    expect("text" in meta.attachments[0]!).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("respects ready(), bounded concurrency (2), deduplication until retry, and cancel()", async () => {
    const db = makeDb();
    const cipher = makeCipher();
    const onSaved = vi.fn();
    let online = false;
    let activeFetches = 0;
    let peakConcurrency = 0;
    const resolvers: Array<() => void> = [];

    const fetch = vi.fn(async (_msgId: string, attId: string): Promise<AttachmentFile> => {
      activeFetches += 1;
      peakConcurrency = Math.max(peakConcurrency, activeFetches);
      if (attId === "att-fail") {
        activeFetches -= 1;
        throw new Error("temporary failure");
      }
      await new Promise<void>((resolve) => resolvers.push(resolve));
      activeFetches -= 1;
      return { filename: `${attId}.txt`, contentType: "text/plain", data: Buffer.from(`content of ${attId}`) };
    });

    const store = new TabAttachments({ db, cipher, fetch, ready: () => online, onSaved });
    managers.push(store);

    const items = ["att-1", "att-2", "att-3", "att-4"].map((attachmentId) => ({
      messageId: "acc1|inbox|10",
      accountId: "acc1",
      attachmentId,
      filename: `${attachmentId}.txt`,
      contentType: "text/plain",
    }));

    // While offline (!ready), nothing is fetched.
    store.schedule("tab-1", items);
    expect(fetch).not.toHaveBeenCalled();

    // Come online -> launches at most 2 concurrent fetches.
    online = true;
    store.schedule("tab-1", items);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(peakConcurrency).toBe(2);

    // Cancel tab-1 while fetches are in flight -> remaining items are never started and onSaved is not called.
    store.cancel("tab-1");
    while (resolvers.length > 0) resolvers.shift()!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onSaved).not.toHaveBeenCalled();
    expect(store.cached("acc1", "acc1|inbox|10", "att-1")).toBeUndefined();

    // Re-schedule after cancel -> completes all 4 with peak concurrency <= 2.
    peakConcurrency = 0;
    fetch.mockClear();
    store.schedule("tab-1", items);
    await vi.waitFor(() => expect(resolvers.length).toBe(2));
    expect(peakConcurrency).toBe(2);
    resolvers.shift()!();
    resolvers.shift()!();
    await vi.waitFor(() => expect(resolvers.length).toBe(2));
    expect(peakConcurrency).toBe(2);
    resolvers.shift()!();
    resolvers.shift()!();
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(store.cached("acc1", "acc1|inbox|10", "att-4")).toEqual({
      status: "text",
      text: "content of att-4",
      hasCode: false,
    });

    // Deduplication: failed item is not retried until retry=true.
    const failItem = {
      messageId: "acc1|inbox|11",
      accountId: "acc1",
      attachmentId: "att-fail",
      filename: "bad.txt",
      contentType: "text/plain",
    };
    fetch.mockClear();
    store.schedule("tab-2", [failItem]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    store.schedule("tab-2", [failItem], false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(1);

    // Explicit retry=true clears attempted set and retries.
    store.schedule("tab-2", [failItem], true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  });
});
