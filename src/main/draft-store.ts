import { copyFileSync, existsSync, readFileSync } from "node:fs";

import { z } from "zod";

import { savedDraftSchema } from "@shared/schemas";
import { MAX_SAVED_DRAFTS, type SavedDraft } from "@shared/types";

import { writePrivateFile, type Cipher } from "./category-store";
import { reportError } from "./events";
import { migrate, NewerFileError } from "./migrate";

const VERSION = 2;
const fileSchema = z.object({ version: z.number().int().min(1), data: z.string() });
const STEPS = {
  // Version 2 allows attachment origin to be recorded. The older files keep their unknown origin.
  1: (payload: unknown) => payload,
};

/** Newest first, as the Drafts folder lists them. */
const newestFirst = (a: SavedDraft, b: SavedDraft) => Date.parse(b.savedAt) - Date.parse(a.savedAt) || 0;

/**
 * Drafts the user put aside, kept in one file on this computer. They never reach a mail server.
 * The text is private, so the file is encrypted with the OS keychain like the mail cache. A draft
 * is written the moment it is saved (not after a delay), so closing the app right after cannot
 * lose it. When encryption is unavailable saving fails loudly instead of pretending to work, and
 * a file that cannot be read is copied aside rather than overwritten.
 */
export class DraftStore {
  private drafts: SavedDraft[] = [];
  private newer: NewerFileError | undefined;
  private readonly delivering = new Set<string>();

  constructor(
    private readonly filePath: string,
    private readonly cipher: Cipher,
  ) {
    this.load();
  }

  list(): SavedDraft[] {
    return [...this.drafts];
  }

  /** A saved draft and its server copy identify the same message, across the composer and CLI. */
  async duringDelivery<T>(id: string, serverId: string | undefined, deliver: () => T | Promise<T>): Promise<T> {
    const ids = serverId === undefined ? [id] : [id, serverId];
    if (ids.some((key) => this.delivering.has(key))) throw new Error("This draft is already being sent.");
    for (const key of ids) this.delivering.add(key);
    try {
      return await deliver();
    } finally {
      for (const key of ids) this.delivering.delete(key);
    }
  }

  /** Saves (or replaces, by id) a draft and returns the new list. Throws if it could not be written. */
  save(draft: SavedDraft, expected?: string | null): SavedDraft[] {
    this.checkVersion(draft.id, expected);
    if (expected === null && draft.serverMessageId && this.drafts.some((existing) => existing.serverMessageId === draft.serverMessageId)) {
      throw new Error("This server draft already has a local copy. Run minimail draft list.");
    }
    const next = [draft, ...this.drafts.filter((existing) => existing.id !== draft.id)]
      .sort(newestFirst)
      .slice(0, MAX_SAVED_DRAFTS);
    this.write(next);
    return this.list();
  }

  remove(id: string, expected?: string | null): SavedDraft[] {
    this.checkVersion(id, expected);
    if (this.drafts.some((draft) => draft.id === id)) this.write(this.drafts.filter((draft) => draft.id !== id));
    return this.list();
  }

  private checkVersion(id: string, expected: string | null | undefined): void {
    if (expected === undefined) return;
    const current = this.drafts.find((draft) => draft.id === id)?.savedAt ?? null;
    if (current !== expected) throw new Error("The draft changed meanwhile. Run minimail draft list again.");
  }

  private write(next: SavedDraft[]): void {
    if (this.newer) throw this.newer;
    if (!this.cipher.isEncryptionAvailable()) {
      throw new Error("Secure storage is unavailable, so drafts cannot be saved.");
    }
    const data = this.cipher.encryptString(JSON.stringify(next)).toString("base64");
    writePrivateFile(this.filePath, JSON.stringify({ version: VERSION, data }));
    this.drafts = next;
  }

  private load(): void {
    if (!existsSync(this.filePath) || !this.cipher.isEncryptionAvailable()) return;
    try {
      const file = fileSchema.parse(JSON.parse(readFileSync(this.filePath, "utf8")));
      if (file.version > VERSION) throw new NewerFileError(file.version, VERSION);
      const plain: unknown = JSON.parse(this.cipher.decryptString(Buffer.from(file.data, "base64")));
      const upgraded = migrate(plain, file.version, VERSION, STEPS);
      // One damaged draft must not take the others with it.
      this.drafts = z
        .array(z.unknown())
        .parse(upgraded)
        .flatMap((item) => {
          const parsed = savedDraftSchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        })
        .sort(newestFirst)
        .slice(0, MAX_SAVED_DRAFTS);
    } catch (error) {
      if (error instanceof NewerFileError) {
        this.newer = error;
        reportError("storage", "The drafts were saved by a newer version of MiniMail and were left untouched", error);
        return;
      }
      reportError("storage", "Could not read the drafts file; starting empty", error);
      this.drafts = [];
      try {
        // The next save would replace the file; keep what was there so it can still be recovered.
        copyFileSync(this.filePath, `${this.filePath}.unreadable`);
      } catch (copyError) {
        reportError("storage", "Could not keep a copy of the unreadable drafts file", copyError);
      }
    }
  }
}
