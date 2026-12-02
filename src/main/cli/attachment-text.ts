import { inflateRawSync } from "node:zlib";

import { SaxesParser, type SaxesTagPlain } from "saxes";

import { htmlToText } from "@shared/verification-code";

/**
 * The text of an attachment for the CLI, and nothing else: no file is written, nothing is opened or run. A file that is a
 * script or a program is never given at all, only named; a type this cannot read says so.
 */

export type AttachmentReading =
  | { kind: "text"; format: string; text: string }
  /** A script or program: only its name, type and size are given. */
  | { kind: "program"; reason: string }
  | { kind: "unreadable"; reason: string };

/** Largest a single part of an Office file may inflate to (internal: stops a zip bomb, not a real document). */
const MAX_PART_BYTES = 200 * 1024 * 1024;

const PROGRAM_EXTENSIONS = new Set([
  "py", "pyw", "pyc", "sh", "bash", "zsh", "fish", "csh", "ksh", "command", "js", "mjs", "cjs", "jse", "vbs", "vbe", "wsf", "wsh",
  "ps1", "psm1", "bat", "cmd", "com", "exe", "scr", "msi", "dll", "sys", "so", "dylib", "app", "pkg", "dmg", "jar", "class", "apk",
  "ipa", "bin", "run", "out", "elf", "pl", "pm", "rb", "php", "lua", "tcl", "applescript", "scpt", "scptd", "workflow", "action",
  "osx", "hta", "lnk", "reg", "inf", "cpl", "iso", "img", "deb", "rpm", "appimage", "bundle",
]);

const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "csv", "tsv", "json", "xml", "log", "ics", "vcf", "yaml", "yml", "ini", "toml", "srt", "tex", "html", "htm"]);

const extensionOf = (filename: string): string => /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? "";

/** Whether the first bytes are those of a script (`#!`) or an executable of Windows, Linux or macOS. */
export function startsLikeProgram(data: Buffer): boolean {
  if (data.length >= 2 && data[0] === 0x23 && data[1] === 0x21) return true;
  if (data.length >= 2 && data[0] === 0x4d && data[1] === 0x5a) return true;
  if (data.length >= 4) {
    const head = data.readUInt32BE(0);
    // ELF; Mach-O in both byte orders, and a universal binary (which Java classes share).
    if (head === 0x7f454c46 || head === 0xfeedface || head === 0xfeedfacf || head === 0xcefaedfe || head === 0xcffaedfe || head === 0xcafebabe) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Zip (the container of docx, xlsx and pptx)
// ---------------------------------------------------------------------------------------------

/** The files of a zip, read from its central directory. Throws when it is not one this can read (zip64, damaged). */
export function readZip(data: Buffer): Map<string, () => Buffer> {
  let end = -1;
  for (let at = data.length - 22; at >= Math.max(0, data.length - 22 - 65_535); at -= 1) {
    if (data.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("not a zip file");
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  const parts = new Map<string, () => Buffer>();
  for (let index = 0; index < count; index += 1) {
    if (data.readUInt32LE(at) !== 0x02014b50) throw new Error("damaged zip file");
    const method = data.readUInt16LE(at + 10);
    const size = data.readUInt32LE(at + 20);
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const commentLength = data.readUInt16LE(at + 32);
    const local = data.readUInt32LE(at + 42);
    const name = data.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (size === 0xffffffff || local === 0xffffffff) throw new Error("zip64 files are not read");
    parts.set(name, () => {
      if (data.readUInt32LE(local) !== 0x04034b50) throw new Error("damaged zip file");
      const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
      const packed = data.subarray(start, start + size);
      if (method === 0) return packed;
      if (method === 8) return inflateRawSync(packed, { maxOutputLength: MAX_PART_BYTES });
      throw new Error("a compression this does not read");
    });
  }
  return parts;
}

// ---------------------------------------------------------------------------------------------
// Office files
// ---------------------------------------------------------------------------------------------

function parse(xml: string, on: (parser: SaxesParser) => void): void {
  const parser = new SaxesParser();
  on(parser);
  parser.write(xml).close();
}

function paragraphsOf(xml: string, run: string, paragraph: string, extra: (tag: SaxesTagPlain, out: string[]) => void): string {
  const out: string[] = [];
  let inRun = false;
  parse(xml, (parser) => {
    parser.on("opentag", (tag) => {
      if (tag.name === run) inRun = true;
      else extra(tag as SaxesTagPlain, out);
    });
    parser.on("closetag", (tag) => {
      if (tag.name === run) inRun = false;
      else if (tag.name === paragraph) out.push("\n");
    });
    parser.on("text", (text) => {
      if (inRun) out.push(text);
    });
  });
  return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function docxText(parts: Map<string, () => Buffer>): string {
  const body = parts.get("word/document.xml");
  if (!body) throw new Error("no document in this file");
  return paragraphsOf(body().toString("utf8"), "w:t", "w:p", (tag, out) => {
    if (tag.name === "w:tab") out.push("\t");
    else if (tag.name === "w:br" || tag.name === "w:cr") out.push("\n");
  });
}

function pptxText(parts: Map<string, () => Buffer>): string {
  const slides = [...parts.keys()]
    .map((name) => ({ name, number: Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(name)?.[1]) }))
    .filter((slide) => Number.isFinite(slide.number))
    .sort((a, b) => a.number - b.number);
  if (slides.length === 0) throw new Error("no slides in this file");
  return slides
    .map((slide) => `## Slide ${slide.number}\n${paragraphsOf(parts.get(slide.name)!().toString("utf8"), "a:t", "a:p", () => undefined)}`)
    .join("\n\n");
}

/** The column of a cell reference like `C12`, from 0. */
function columnOf(reference: string): number {
  let column = 0;
  for (const letter of /^[A-Z]+/i.exec(reference)?.[0].toUpperCase() ?? "") column = column * 26 + (letter.charCodeAt(0) - 64);
  return Math.max(column - 1, 0);
}

function sharedStrings(parts: Map<string, () => Buffer>): string[] {
  const table = parts.get("xl/sharedStrings.xml");
  if (!table) return [];
  const strings: string[] = [];
  let current: string[] | null = null;
  let inText = false;
  parse(table().toString("utf8"), (parser) => {
    parser.on("opentag", (tag) => {
      if (tag.name === "si") current = [];
      else if (tag.name === "t") inText = true;
    });
    parser.on("closetag", (tag) => {
      if (tag.name === "t") inText = false;
      else if (tag.name === "si" && current) {
        strings.push(current.join(""));
        current = null;
      }
    });
    parser.on("text", (text) => {
      if (inText && current) current.push(text);
    });
  });
  return strings;
}

function sheetNames(parts: Map<string, () => Buffer>): { name: string; file: string }[] {
  const book = parts.get("xl/workbook.xml");
  const rels = parts.get("xl/_rels/workbook.xml.rels");
  if (!book || !rels) throw new Error("no workbook in this file");
  const targets = new Map<string, string>();
  parse(rels().toString("utf8"), (parser) => {
    parser.on("opentag", (tag) => {
      if (tag.name === "Relationship") targets.set(String(tag.attributes["Id"]), String(tag.attributes["Target"]));
    });
  });
  const sheets: { name: string; file: string }[] = [];
  parse(book().toString("utf8"), (parser) => {
    parser.on("opentag", (tag) => {
      if (tag.name !== "sheet") return;
      const target = targets.get(String(tag.attributes["r:id"]));
      if (target) sheets.push({ name: String(tag.attributes["name"]), file: target.startsWith("/") ? target.slice(1) : `xl/${target}` });
    });
  });
  return sheets;
}

function xlsxText(parts: Map<string, () => Buffer>): string {
  const strings = sharedStrings(parts);
  const sections: string[] = [];
  for (const sheet of sheetNames(parts)) {
    const file = parts.get(sheet.file);
    if (!file) continue;
    const rows: string[] = [];
    let cells: string[] = [];
    let column = 0;
    let kind = "";
    let value: string[] = [];
    let reading: "v" | "t" | null = null;
    parse(file().toString("utf8"), (parser) => {
      parser.on("opentag", (tag) => {
        if (tag.name === "row") cells = [];
        else if (tag.name === "c") {
          column = columnOf(String(tag.attributes["r"] ?? ""));
          kind = String(tag.attributes["t"] ?? "");
          value = [];
        } else if (tag.name === "v") reading = "v";
        else if (tag.name === "t") reading = "t";
      });
      parser.on("closetag", (tag) => {
        if (tag.name === "v" || tag.name === "t") reading = null;
        else if (tag.name === "c") {
          const raw = value.join("");
          while (cells.length < column) cells.push("");
          cells[column] = kind === "s" ? (strings[Number(raw)] ?? "") : raw;
        } else if (tag.name === "row") rows.push(cells.join("\t").replace(/\t+$/, ""));
      });
      parser.on("text", (text) => {
        if (reading) value.push(text);
      });
    });
    sections.push(`## ${sheet.name}\n${rows.join("\n")}`);
  }
  if (sections.length === 0) throw new Error("no sheets in this file");
  return sections.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Plain text
// ---------------------------------------------------------------------------------------------

function decode(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return data.toString("utf16le", 2);
  const text = data.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Whether the bytes look like text: no zero bytes in the start (a UTF-16 file is handled before). */
function looksLikeText(data: Buffer): boolean {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return true;
  const head = data.subarray(0, 4096);
  return !head.includes(0);
}

/** What an attachment says, as text, when it is a kind this reads; otherwise why it does not. */
export function readAttachment(file: { filename: string; contentType: string; data: Buffer }): AttachmentReading {
  const extension = extensionOf(file.filename);
  const type = file.contentType.toLowerCase();
  if (PROGRAM_EXTENSIONS.has(extension) || startsLikeProgram(file.data) || /x-(sh|shellscript|python|perl|ruby)|javascript|x-msdownload|x-executable/.test(type)) {
    return { kind: "program", reason: "This is a script or a program. MiniMail never gives its content to the CLI, so that nothing in it can be run by mistake." };
  }
  const isZip = file.data.length > 4 && file.data[0] === 0x50 && file.data[1] === 0x4b;
  try {
    if (isZip && (extension === "docx" || extension === "docm" || extension === "dotx")) return { kind: "text", format: "Word document", text: docxText(readZip(file.data)) };
    if (isZip && (extension === "xlsx" || extension === "xlsm")) return { kind: "text", format: "Excel workbook", text: xlsxText(readZip(file.data)) };
    if (isZip && (extension === "pptx" || extension === "pptm")) return { kind: "text", format: "PowerPoint presentation", text: pptxText(readZip(file.data)) };
  } catch (error) {
    // expected: a damaged or unusual Office file is the sender's, and is said back as a reason.
    return { kind: "unreadable", reason: `This ${extension} file could not be read (${error instanceof Error ? error.message : "unknown error"}).` };
  }
  if (extension === "pdf" || type === "application/pdf") return { kind: "unreadable", reason: "PDF text is not readable through the CLI yet." };
  if (type.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp", "heic", "tiff", "bmp", "svg"].includes(extension)) return { kind: "unreadable", reason: "An image has no text to give." };
  const textual = TEXT_EXTENSIONS.has(extension) || type.startsWith("text/") || type === "application/json" || type.endsWith("+xml") || type === "application/xml";
  if (textual && looksLikeText(file.data)) {
    const text = decode(file.data);
    return { kind: "text", format: extension === "html" || extension === "htm" || type === "text/html" ? "HTML page" : "Text file", text: extension === "html" || extension === "htm" || type === "text/html" ? htmlToText(text) : text };
  }
  return { kind: "unreadable", reason: "This type of file cannot be read as text." };
}
