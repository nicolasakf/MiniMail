import { deflateRawSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { readAttachment, startsLikeProgram } from "./attachment-text";

/** A zip of these files, deflated, as an Office file is. */
function zip(files: Record<string, string>, method: 0 | 8 = 8): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const packed = method === 8 ? deflateRawSync(raw) : raw;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(method, 10);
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

const file = (filename: string, data: Buffer | string, contentType = "application/octet-stream") => ({ filename, contentType, data: Buffer.isBuffer(data) ? data : Buffer.from(data) });

describe("startsLikeProgram", () => {
  it("knows a shebang and the executables of Windows, Linux and macOS", () => {
    expect(startsLikeProgram(Buffer.from("#!/bin/sh\n"))).toBe(true);
    expect(startsLikeProgram(Buffer.from("MZ\u0090\u0000"))).toBe(true);
    expect(startsLikeProgram(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2]))).toBe(true);
    expect(startsLikeProgram(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7]))).toBe(true);
    expect(startsLikeProgram(Buffer.from("Hello"))).toBe(false);
    expect(startsLikeProgram(Buffer.alloc(0))).toBe(false);
  });
});

describe("readAttachment: scripts and programs", () => {
  it("never reads one, by its name, its type or its first bytes", () => {
    expect(readAttachment(file("fix.py", "print(1)", "text/x-python"))).toMatchObject({ kind: "program" });
    expect(readAttachment(file("RUN.SH", "echo hi"))).toMatchObject({ kind: "program" });
    expect(readAttachment(file("notes.txt", "#!/usr/bin/env python\nprint(1)", "text/plain"))).toMatchObject({ kind: "program" });
    expect(readAttachment(file("photo.jpg", Buffer.from([0x7f, 0x45, 0x4c, 0x46])))).toMatchObject({ kind: "program" });
    expect(readAttachment(file("a.bin", "x", "application/x-sh"))).toMatchObject({ kind: "program" });
    expect(readAttachment(file("x.app", "x"))).toMatchObject({ kind: "program" });
  });
});

describe("readAttachment: text", () => {
  it("decodes text, a byte order mark and UTF-16", () => {
    expect(readAttachment(file("a.csv", "a,b\n1,2", "text/csv"))).toEqual({ kind: "text", format: "Text file", text: "a,b\n1,2" });
    expect(readAttachment(file("a.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("héllo")])))).toMatchObject({ text: "héllo" });
    expect(readAttachment(file("a.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi", "utf16le")])))).toMatchObject({ text: "hi" });
  });

  it("turns an HTML page into its text, without its scripts", () => {
    const reading = readAttachment(file("page.html", "<style>x{}</style><p>Hello</p><script>alert(1)</script>", "text/html"));
    expect(reading).toMatchObject({ kind: "text", format: "HTML page" });
    expect(JSON.stringify(reading)).toContain("Hello");
    expect(JSON.stringify(reading)).not.toContain("alert");
  });

  it("does not take binary data for text, a PDF, or an image", () => {
    expect(readAttachment(file("a.dat", Buffer.from([1, 2, 0, 3]), "text/plain"))).toMatchObject({ kind: "unreadable" });
    expect(readAttachment(file("a.pdf", "%PDF-1.7", "application/pdf"))).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("PDF") });
    expect(readAttachment(file("a.png", Buffer.from([0x89, 0x50]), "image/png"))).toMatchObject({ kind: "unreadable" });
  });
});

describe("readAttachment: Office files", () => {
  it("reads a Word document: paragraphs, tabs and line breaks", () => {
    const xml = `<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:tab/><w:t>there</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t><w:br/><w:t>line</w:t></w:r></w:p></w:body></w:document>`;
    expect(readAttachment(file("a.docx", zip({ "word/document.xml": xml })))).toEqual({ kind: "text", format: "Word document", text: "Hello\tthere\nSecond\nline" });
  });

  it("reads a stored (uncompressed) zip too", () => {
    const xml = `<w:document><w:p><w:r><w:t>Plain</w:t></w:r></w:p></w:document>`;
    expect(readAttachment(file("a.docx", zip({ "word/document.xml": xml }, 0)))).toMatchObject({ text: "Plain" });
  });

  it("reads an Excel workbook: sheets by name, shared strings, numbers and empty cells", () => {
    const parts = {
      "xl/workbook.xml": `<workbook><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<sst><si><t>Item</t></si><si><r><t>Rent</t></r><r><t> day</t></r></si><si><t>Remember</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>42</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>1200.5</v></c></row></sheetData></worksheet>`,
      "xl/worksheets/sheet2.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>2</v></c></row></sheetData></worksheet>`,
    };
    expect(readAttachment(file("b.xlsx", zip(parts)))).toEqual({
      kind: "text",
      format: "Excel workbook",
      text: "## Budget\nItem\t\t42\nRent day\t1200.5\n\n## Notes\nRemember",
    });
  });

  it("reads a PowerPoint in slide order", () => {
    const slide = (text: string) => `<p:sld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
    const parts = { "ppt/slides/slide2.xml": slide("Second"), "ppt/slides/slide10.xml": slide("Tenth"), "ppt/slides/slide1.xml": slide("First") };
    expect(readAttachment(file("c.pptx", zip(parts)))).toEqual({ kind: "text", format: "PowerPoint presentation", text: "## Slide 1\nFirst\n\n## Slide 2\nSecond\n\n## Slide 10\nTenth" });
  });

  it("says so when an Office file is damaged or is not one, instead of failing", () => {
    expect(readAttachment(file("a.docx", "this is not a zip"))).toMatchObject({ kind: "unreadable" });
    expect(readAttachment(file("a.docx", zip({ "other.xml": "<x/>" })))).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("no document") });
    expect(readAttachment(file("a.docx", zip({ "word/document.xml": "<w:document><w:p>" })))).toMatchObject({ kind: "unreadable" });
  });
});
