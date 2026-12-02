import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { reportError } from "../events";
import { readZip, startsLikeProgram } from "./attachment-text";

/**
 * Saving an attachment for the agent to read with its own tools. Only files whose bytes prove they are data that cannot
 * be run (a PDF, an image, an Office file without macros) are saved, whatever they are called: a script renamed
 * `invoice.pdf` is refused, and a PNG named `fix.py` is saved as `fix.png`. Text files are read with `attachment`.
 */

export type SaveableKind = "pdf" | "png" | "jpeg" | "gif" | "webp" | "docx" | "xlsx" | "pptx";

/** The extension each kind is saved under, so the name always says what the bytes are. */
const EXTENSIONS: Readonly<Record<SaveableKind, string>> = { pdf: "pdf", png: "png", jpeg: "jpg", gif: "gif", webp: "webp", docx: "docx", xlsx: "xlsx", pptx: "pptx" };

const startsWith = (data: Buffer, bytes: readonly number[], at = 0): boolean => data.length >= at + bytes.length && bytes.every((byte, index) => data[at + index] === byte);
const ascii = (text: string): number[] => [...text].map((letter) => letter.charCodeAt(0));

/** What these bytes are, when it is a kind that is saved; otherwise why not. */
export function verifySaveable(data: Buffer): { kind: SaveableKind; extension: string } | { refused: string } {
  const kind = kindOf(data);
  if ("refused" in kind) return kind;
  return { kind: kind.kind, extension: EXTENSIONS[kind.kind] };
}

function kindOf(data: Buffer): { kind: SaveableKind } | { refused: string } {
  if (startsLikeProgram(data)) return { refused: "This is a script or a program, which is never saved." };
  if (startsWith(data, ascii("%PDF-"))) return { kind: "pdf" };
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: "png" };
  if (startsWith(data, [0xff, 0xd8, 0xff])) return { kind: "jpeg" };
  if (startsWith(data, ascii("GIF87a")) || startsWith(data, ascii("GIF89a"))) return { kind: "gif" };
  if (startsWith(data, ascii("RIFF")) && startsWith(data, ascii("WEBP"), 8)) return { kind: "webp" };
  if (startsWith(data, [0x50, 0x4b, 0x03, 0x04])) {
    let names: string[];
    try {
      names = [...readZip(data).keys()];
    } catch {
      // expected: a zip that cannot be read is the sender's, and is said back as a reason.
      return { refused: "This archive could not be read, so it is not saved." };
    }
    if (names.some((name) => /vbaproject\.bin$/i.test(name))) return { refused: "This Office file carries macros, which are never saved." };
    if (!names.includes("[Content_Types].xml")) return { refused: "An archive is not saved: only Word, Excel and PowerPoint files are." };
    if (names.includes("word/document.xml")) return { kind: "docx" };
    if (names.includes("xl/workbook.xml")) return { kind: "xlsx" };
    if (names.includes("ppt/presentation.xml")) return { kind: "pptx" };
    return { refused: "An archive is not saved: only Word, Excel and PowerPoint files are." };
  }
  return { refused: "Only PDF, PNG, JPEG, GIF, WebP, Word, Excel and PowerPoint files are saved. A text file can be read with `minimail attachment`." };
}

/** A file name that is safe to write: no folders, no odd characters, never hidden, and the extension of what the bytes are. */
export function safeName(filename: string, extension: string): string {
  const base = (filename.split(/[\\/]/).pop() ?? "").replace(/\.[A-Za-z0-9]{1,8}$/, "");
  const clean = base
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N} ._()-]/gu, "_")
    .replace(/^[.\s_-]+|[\s]+$/g, "")
    .slice(0, 80)
    .trim();
  return `${clean || "attachment"}.${extension}`;
}

/** How long a saved file is kept. */
export const SAVED_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The folder the saved files go in, which belongs to MiniMail. Only the person's account can enter it, files have no
 * execute permission, and each message's files are in a folder of their own. What is older than `SAVED_KEPT_MS` is removed.
 */
export class AttachmentStore {
  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** Writes the file and returns where it is. The same message and file saved again replace the earlier copy. */
  save(key: string, filename: string, extension: string, data: Buffer): string {
    this.purge();
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    chmodSync(this.root, 0o700);
    const folder = join(this.root, createHash("sha256").update(key).digest("hex").slice(0, 16));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, safeName(filename, extension));
    writeFileSync(path, data, { mode: 0o600 });
    // A file that was there keeps its old permissions when it is overwritten.
    chmodSync(path, 0o600);
    return path;
  }

  /** Removes the folders kept longer than `keptMs`. Returns how many. */
  purge(keptMs = SAVED_KEPT_MS): number {
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      // expected: nothing was ever saved, so there is no folder to look through.
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      const folder = join(this.root, name);
      try {
        const { mtimeMs, ctimeMs } = statSync(folder);
        if (this.now() - Math.max(mtimeMs, ctimeMs) < keptMs) continue;
        rmSync(folder, { recursive: true, force: true });
        removed += 1;
      } catch (error) {
        reportError("cli", "Could not remove an old saved attachment", error);
      }
    }
    return removed;
  }
}
