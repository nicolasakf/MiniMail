import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import type { MessageSummary } from "@shared/types";
import type { Cipher } from "../category-store";
import { readAttachment, type AttachmentReading } from "../cli/attachment-text";
import { attachmentCarriesCode, maskLinks } from "../cli/redact";
import { reportError, reportWarning } from "../events";
import type { AttachmentFile, StoredBody } from "../providers/types";
import { reportSyncFailure } from "../sync-failures";
import { extractPdfText, hasPdfHeader } from "./pdf-text";
import type { TabAttachment } from "./starter";

export type CachedAttachment =
  | { status: "text"; text: string; hasCode: boolean }
  | { status: "unreadable" };

export interface MissingAttachment {
  messageId: string;
  accountId: string;
  attachmentId: string;
  filename: string;
  contentType: string;
}

export interface AttachmentInspection {
  attachments: TabAttachment[];
  hasCode: boolean;
  missing: MissingAttachment[];
}

export interface TabAttachmentsOptions {
  db: DatabaseSync | null;
  cipher: Cipher;
  fetch: (messageId: string, attachmentId: string) => Promise<AttachmentFile>;
  ready: () => boolean;
  onSaved: () => void;
  /** Skip downloading attachments larger than this (default 25 MiB). */
  maxBytes?: number;
}

const CONCURRENCY = 2;
const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_MEMORY_ENTRIES = 2_000;
const PROGRESSIVE_NOTIFY_EVERY = 6;

const cachedSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("text"), text: z.string(), hasCode: z.boolean() }),
  z.object({ status: z.literal("unreadable") }),
]);

const PROGRAM_EXTENSIONS = new Set([
  "py", "pyw", "pyc", "sh", "bash", "zsh", "fish", "csh", "ksh", "command", "js", "mjs", "cjs", "jse", "vbs", "vbe", "wsf", "wsh",
  "ps1", "psm1", "bat", "cmd", "com", "exe", "scr", "msi", "dll", "sys", "so", "dylib", "app", "pkg", "dmg", "jar", "class", "apk",
  "ipa", "bin", "run", "out", "elf", "pl", "pm", "rb", "php", "lua", "tcl", "applescript", "scpt", "scptd", "workflow", "action",
  "osx", "hta", "lnk", "reg", "inf", "cpl", "iso", "img", "deb", "rpm", "appimage", "bundle",
]);

const PROGRAM_MIME = /x-(sh|shellscript|python|perl|ruby)|javascript|x-msdownload|x-executable/;

const NON_TEXT_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tiff", "tif", "bmp", "svg", "ico", "avif",
  "mp4", "mov", "m4v", "avi", "mkv", "webm", "wmv",
  "mp3", "wav", "m4a", "aac", "ogg", "flac", "opus",
  "zip", "gz", "tgz", "tar", "bz2", "xz", "rar", "7z", "zst",
  "ttf", "otf", "woff", "woff2", "psd", "ai", "eps",
]);

const OFFICE_EXTENSIONS = new Set(["docx", "docm", "dotx", "xlsx", "xlsm", "pptx", "pptm"]);

const OFFICE_MIMES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-word.document.macroenabled.12",
  "application/vnd.ms-excel.sheet.macroenabled.12",
  "application/vnd.ms-powerpoint.presentation.macroenabled.12",
]);

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "xml", "log", "ics", "vcf",
  "yaml", "yml", "ini", "toml", "srt", "tex", "html", "htm",
]);

const extensionOf = (filename: string): string => /\.([a-z0-9]+)$/i.exec(filename.trim())?.[1]?.toLowerCase() ?? "";

const mimeOf = (contentType: string): string => contentType.split(";")[0]?.trim().toLowerCase() ?? "";

/**
 * Quick metadata pre-filter so MiniMail does not download images, videos, archives, or executables
 * when fetching attachments for a sidebar tab.
 */
export function isReadableAttachment(meta: { filename: string; contentType: string }): boolean {
  const ext = extensionOf(meta.filename);
  const mime = mimeOf(meta.contentType);

  if (PROGRAM_EXTENSIONS.has(ext) || PROGRAM_MIME.test(mime)) return false;
  if (NON_TEXT_EXTENSIONS.has(ext)) return false;
  if (mime.startsWith("image/") || mime.startsWith("video/") || mime.startsWith("audio/")) return false;

  if (ext === "pdf" || mime === "application/pdf") return true;
  if (OFFICE_EXTENSIONS.has(ext) || OFFICE_MIMES.has(mime)) return true;
  if (TEXT_EXTENSIONS.has(ext)) return true;
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml" || mime.endsWith("+xml")) return true;

  return false;
}

/**
 * Extracts text from a downloaded attachment for sidebar tabs.
 * Always screens scripts/programs first through `readAttachment`, and extends safe reading to local PDFs.
 */
export function readExtensionAttachment(file: { filename: string; contentType: string; data: Buffer }): AttachmentReading {
  const mime = mimeOf(file.contentType);
  const first = readAttachment({ ...file, contentType: mime });
  if (first.kind === "program" || first.kind === "text") return first;

  const ext = extensionOf(file.filename);
  if (ext === "pdf" || mime === "application/pdf" || hasPdfHeader(file.data)) {
    const pdf = extractPdfText(file.data);
    if (pdf.kind === "text") {
      return { kind: "text", format: "PDF document", text: pdf.text };
    }
    return { kind: "unreadable", reason: pdf.reason };
  }

  return first;
}

function cleanText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function cacheKey(accountId: string, messageId: string, attachmentId: string): string {
  return `${accountId}\0${messageId}\0${attachmentId}`;
}

function sanitizeCached(entry: CachedAttachment): CachedAttachment {
  if (entry.status === "text" && entry.hasCode) {
    // Screening invariant: never expose attachment text once flagged as carrying a sign-in code.
    return { status: "text", text: "", hasCode: true };
  }
  return entry;
}

interface Queue {
  waiting: MissingAttachment[];
  attempted: Set<string>;
  inFlight: number;
  savedCount: number;
  unsentSaves: number;
}

/**
 * Encrypted SQLite cache and bounded background downloader for readable sidebar-tab attachments.
 * Screens every extracted text for sign-in codes and masks link paths before returning text.
 */
export class TabAttachments {
  private readonly memory = new Map<string, CachedAttachment>();
  private readonly queues = new Map<string, Queue>();
  private readonly inFlightFetches = new Map<string, Promise<AttachmentFile>>();
  private readonly maxBytes: number;

  constructor(private readonly options: TabAttachmentsOptions) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  }

  cancel(tabId: string): void {
    this.queues.delete(tabId);
  }

  stop(): void {
    this.queues.clear();
  }

  remaining(tabId: string): number {
    const queue = this.queues.get(tabId);
    return queue?.inFlight ? queue.waiting.length + queue.inFlight : 0;
  }

  dropAccount(accountId: string): void {
    const prefix = `${accountId}\0`;
    for (const key of this.memory.keys()) {
      if (key.startsWith(prefix)) this.memory.delete(key);
    }
    try {
      this.options.db?.prepare("DELETE FROM tab_attachments WHERE account = ?").run(accountId);
    } catch (error) {
      reportError("storage", "Could not forget cached tab attachments for a removed account", error, { accountId });
    }
  }

  cached(accountId: string, messageId: string, attachmentId: string): CachedAttachment | undefined {
    const key = cacheKey(accountId, messageId, attachmentId);
    const hit = this.memory.get(key);
    if (hit) return hit;

    const { db, cipher } = this.options;
    if (!db || !cipher.isEncryptionAvailable()) return undefined;
    try {
      const row = db
        .prepare("SELECT data FROM tab_attachments WHERE account = ? AND message = ? AND attachment = ?")
        .get(accountId, messageId, attachmentId) as { data: Uint8Array } | undefined;
      if (!row) return undefined;
      const parsed = cachedSchema.parse(JSON.parse(cipher.decryptString(Buffer.from(row.data))));
      const safe = sanitizeCached(parsed);
      this.remember(key, safe);
      return safe;
    } catch (error) {
      reportWarning("extensions", "Could not read a cached tab attachment", error);
      try {
        db.prepare("DELETE FROM tab_attachments WHERE account = ? AND message = ? AND attachment = ?")
          .run(accountId, messageId, attachmentId);
      } catch {
        // expected: best-effort cleanup when the database is unavailable or closed
      }
      return undefined;
    }
  }

  inspect(row: MessageSummary, saved?: StoredBody, includeText = false): AttachmentInspection {
    if (!saved || saved.attachments.length === 0) {
      return { attachments: [], hasCode: false, missing: [] };
    }

    const attachments: TabAttachment[] = [];
    const missing: MissingAttachment[] = [];
    let hasCode = false;

    for (const att of saved.attachments) {
      const item: TabAttachment = {
        id: att.id,
        name: att.filename,
        contentType: att.contentType,
        size: att.size,
      };
      const entry = this.cached(row.accountId, row.id, att.id);
      if (entry?.status === "text" && entry.hasCode) {
        hasCode = true;
      }

      if (includeText) {
        if (!isReadableAttachment(att) || att.size > this.maxBytes) {
          item.text = null;
        } else if (entry) {
          if (entry.status === "unreadable" || entry.hasCode) {
            item.text = null;
          } else {
            item.text = maskLinks(entry.text);
          }
        } else {
          missing.push({
            messageId: row.id,
            accountId: row.accountId,
            attachmentId: att.id,
            filename: att.filename,
            contentType: att.contentType,
          });
        }
      }

      attachments.push(item);
    }

    if (hasCode) {
      if (includeText) {
        for (const item of attachments) item.text = null;
      }
      return { attachments, hasCode: true, missing: [] };
    }

    return { attachments, hasCode: false, missing };
  }

  schedule(tabId: string, missing: MissingAttachment[], retry = false): void {
    const queue = this.queues.get(tabId) ?? { waiting: [], attempted: new Set<string>(), inFlight: 0, savedCount: 0, unsentSaves: 0 };
    this.queues.set(tabId, queue);
    if (retry) queue.attempted.clear();

    const seen = new Set<string>();
    queue.waiting = missing.filter((item) => {
      if (!isReadableAttachment(item)) return false;
      const key = cacheKey(item.accountId, item.messageId, item.attachmentId);
      if (seen.has(key) || queue.attempted.has(key)) return false;
      if (this.cached(item.accountId, item.messageId, item.attachmentId)) return false;
      seen.add(key);
      return true;
    });

    if (!queue.waiting.length || !this.options.ready()) return;
    const workers = Math.min(CONCURRENCY - queue.inFlight, queue.waiting.length);
    for (let i = 0; i < workers; i += 1) {
      queue.inFlight += 1;
      void this.drain(tabId, queue);
    }
  }

  private async drain(tabId: string, queue: Queue): Promise<void> {
    const active = () => this.queues.get(tabId) === queue && this.options.ready();
    try {
      while (queue.waiting.length > 0 && active()) {
        const item = queue.waiting.shift()!;
        const key = cacheKey(item.accountId, item.messageId, item.attachmentId);
        if (queue.attempted.has(key)) continue;
        if (this.cached(item.accountId, item.messageId, item.attachmentId)) continue;
        queue.attempted.add(key);

        try {
          const saved = await this.fetchAndStore(item, key, active);
          if (!active()) {
            if (!saved) queue.attempted.delete(key);
            break;
          }
          if (saved) {
            queue.savedCount += 1;
            queue.unsentSaves += 1;
            if (queue.unsentSaves >= PROGRESSIVE_NOTIFY_EVERY) {
              queue.unsentSaves = 0;
              this.options.onSaved();
            }
          }
        } catch (error) {
          if (active()) {
            reportSyncFailure("Could not download an attachment for a sidebar tab", error, { accountId: item.accountId });
          } else {
            queue.attempted.delete(key);
            break;
          }
        }
      }
    } finally {
      queue.inFlight -= 1;
      if (queue.inFlight === 0 && this.queues.get(tabId) === queue && queue.unsentSaves > 0) {
        queue.unsentSaves = 0;
        this.options.onSaved();
      }
    }
  }

  private async fetchAndStore(item: MissingAttachment, key: string, active: () => boolean): Promise<boolean> {
    let pending = this.inFlightFetches.get(key);
    if (!pending) {
      pending = this.options.fetch(item.messageId, item.attachmentId).finally(() => {
        if (this.inFlightFetches.get(key) === pending) this.inFlightFetches.delete(key);
      });
      this.inFlightFetches.set(key, pending);
    }

    const file = await pending;
    if (!active()) return false;

    // Another active tab may have finished storing the exact same attachment first.
    if (this.memory.has(key)) return true;

    let entry: CachedAttachment;
    if (file.data.length > this.maxBytes) {
      entry = { status: "unreadable" };
    } else {
      const filename = file.filename || item.filename;
      const contentType = file.contentType || item.contentType;
      const reading = readExtensionAttachment({ filename, contentType, data: file.data });
      if (reading.kind === "text") {
        const clean = cleanText(reading.text);
        const hasCode = attachmentCarriesCode(filename, reading.text) || attachmentCarriesCode(filename, clean);
        entry = hasCode
          ? { status: "text", text: "", hasCode: true }
          : { status: "text", text: maskLinks(clean), hasCode: false };
      } else {
        entry = { status: "unreadable" };
      }
    }

    this.put(item.accountId, item.messageId, item.attachmentId, entry);
    return true;
  }

  private put(accountId: string, messageId: string, attachmentId: string, entry: CachedAttachment): void {
    const safe = sanitizeCached(entry);
    const key = cacheKey(accountId, messageId, attachmentId);
    this.remember(key, safe);

    const { db, cipher } = this.options;
    if (!db || !cipher.isEncryptionAvailable()) return;
    try {
      const encrypted = cipher.encryptString(JSON.stringify(safe));
      db.prepare("INSERT OR REPLACE INTO tab_attachments (account, message, attachment, data) VALUES (?, ?, ?, ?)")
        .run(accountId, messageId, attachmentId, encrypted);
    } catch (error) {
      reportError("storage", "Could not save a tab attachment", error, { accountId });
    }
  }

  private remember(key: string, entry: CachedAttachment): void {
    if (this.memory.size >= MAX_MEMORY_ENTRIES && !this.memory.has(key)) {
      const oldest = this.memory.keys().next().value;
      if (oldest !== undefined) this.memory.delete(oldest);
    }
    this.memory.set(key, entry);
  }
}
