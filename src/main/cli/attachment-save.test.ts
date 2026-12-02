import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

vi.mock("../events", () => ({ reportError: vi.fn(), wasReported: () => false }));

import { AttachmentStore, safeName, SAVED_KEPT_MS, verifySaveable } from "./attachment-save";

function zip(files: Record<string, string>): Buffer {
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

describe("verifySaveable", () => {
  it("knows a PDF and the common images by their bytes", () => {
    expect(verifySaveable(Buffer.from("%PDF-1.7\n..."))).toEqual({ kind: "pdf", extension: "pdf" });
    expect(verifySaveable(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toEqual({ kind: "png", extension: "png" });
    expect(verifySaveable(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ kind: "jpeg", extension: "jpg" });
    expect(verifySaveable(Buffer.from("GIF89a...."))).toEqual({ kind: "gif", extension: "gif" });
    expect(verifySaveable(Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 2, 3, 4]), Buffer.from("WEBPVP8 ")]))).toEqual({ kind: "webp", extension: "webp" });
  });

  it("knows Word, Excel and PowerPoint files by their parts, and refuses one with macros", () => {
    const parts = { "[Content_Types].xml": "<Types/>" };
    expect(verifySaveable(zip({ ...parts, "word/document.xml": "<w/>" }))).toEqual({ kind: "docx", extension: "docx" });
    expect(verifySaveable(zip({ ...parts, "xl/workbook.xml": "<w/>" }))).toEqual({ kind: "xlsx", extension: "xlsx" });
    expect(verifySaveable(zip({ ...parts, "ppt/presentation.xml": "<w/>" }))).toEqual({ kind: "pptx", extension: "pptx" });
    expect(verifySaveable(zip({ ...parts, "word/document.xml": "<w/>", "word/vbaProject.bin": "x" }))).toMatchObject({ refused: expect.stringContaining("macros") });
  });

  it("refuses scripts, programs, archives and text, whatever they are called", () => {
    for (const data of [Buffer.from("#!/bin/sh\nrm -rf ~"), Buffer.from("MZ\u0090\u0000"), Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("print('hi')"), Buffer.from("just words")]) {
      expect(verifySaveable(data)).toHaveProperty("refused");
    }
    expect(verifySaveable(zip({ "run.sh": "echo hi" }))).toMatchObject({ refused: expect.stringContaining("archive") });
    expect(verifySaveable(zip({ "[Content_Types].xml": "<Types/>", "other.xml": "<x/>" }))).toMatchObject({ refused: expect.stringContaining("archive") });
    expect(verifySaveable(Buffer.from("PK\u0003\u0004 not really a zip"))).toMatchObject({ refused: expect.stringContaining("could not be read") });
    expect(verifySaveable(Buffer.alloc(0))).toHaveProperty("refused");
  });
});

describe("safeName", () => {
  it("keeps a plain name and gives it the extension of what the bytes are", () => {
    expect(safeName("Invoice March.pdf", "pdf")).toBe("Invoice March.pdf");
    expect(safeName("fix.py", "png")).toBe("fix.png");
    expect(safeName("report.tar.gz", "pdf")).toBe("report.tar.pdf");
  });

  it("drops folders, hidden names and odd characters", () => {
    expect(safeName("../../etc/passwd.pdf", "pdf")).toBe("passwd.pdf");
    expect(safeName("C:\\Users\\a\\b.pdf", "pdf")).toBe("b.pdf");
    expect(safeName(".hidden.pdf", "pdf")).toBe("hidden.pdf");
    expect(safeName("a\u0000b\nc.pdf", "pdf")).toBe("a_b_c.pdf");
    expect(safeName("", "pdf")).toBe("attachment.pdf");
    expect(safeName("....", "pdf")).toBe("attachment.pdf");
    expect(safeName("x".repeat(300) + ".pdf", "pdf")).toHaveLength(84);
  });
});

describe("AttachmentStore", () => {
  const folder = () => mkdtempSync(join(tmpdir(), "minimail-saved-"));

  it("writes the file for the person's account only, with no execute permission", () => {
    const store = new AttachmentStore(join(folder(), "saved"));
    const path = store.save("a|inbox|1:2", "plan.pdf", "pdf", Buffer.from("%PDF-1.7"));
    expect(readFileSync(path, "utf8")).toBe("%PDF-1.7");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
    expect(path.endsWith("plan.pdf")).toBe(true);
  });

  it("gives each message's files a folder of their own, and replaces a file saved again", () => {
    const store = new AttachmentStore(join(folder(), "saved"));
    const first = store.save("one", "a.pdf", "pdf", Buffer.from("%PDF-1"));
    const other = store.save("two", "a.pdf", "pdf", Buffer.from("%PDF-2"));
    expect(first).not.toBe(other);
    expect(store.save("one", "a.pdf", "pdf", Buffer.from("%PDF-3"))).toBe(first);
    expect(readFileSync(first, "utf8")).toBe("%PDF-3");
  });

  it("removes what was kept longer than asked, and nothing else", async () => {
    const root = join(folder(), "saved");
    const store = new AttachmentStore(root);
    const old = store.save("old", "a.pdf", "pdf", Buffer.from("%PDF-1"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    const fresh = store.save("fresh", "b.pdf", "pdf", Buffer.from("%PDF-1"));
    // A file's time of change cannot be set back, so the clock is put forward instead.
    const stamp = (path: string): number => {
      const { mtimeMs, ctimeMs } = statSync(join(path, ".."));
      return Math.max(mtimeMs, ctimeMs);
    };
    const clock = stamp(old) + 1001;
    expect(new AttachmentStore(root, () => clock).purge(1000)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(readdirSync(root)).toHaveLength(1);
    expect(new AttachmentStore(join(folder(), "never-made")).purge()).toBe(0);
  });

  it("keeps a file for 30 days", () => {
    expect(SAVED_KEPT_MS).toBe(30 * 24 * 60 * 60 * 1000);
    const store = new AttachmentStore(join(folder(), "saved"));
    const path = store.save("x", "a.pdf", "pdf", Buffer.from("%PDF-1"));
    expect(store.purge()).toBe(0);
    expect(existsSync(path)).toBe(true);
  });
});
