import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import { draftVersionInfo, sameDraftContent, type DraftVersion, type DraftVersionInfo } from "@shared/draft-versions";
import { savedDraftSchema } from "@shared/schemas";
import { MAX_SAVED_DRAFTS, type SavedDraft } from "@shared/types";

import { writePrivateFile, type Cipher } from "./category-store";
import { DraftVersionStore } from "./draft-version-store";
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
  private readonly versions: DraftVersionStore;
  /** The file could not be read, so what is listed is not everything there was. */
  private unread = false;

  constructor(
    private readonly filePath: string,
    private readonly cipher: Cipher,
  ) {
    this.load();
    this.versions = new DraftVersionStore(join(dirname(filePath), "draft-versions.json"), cipher);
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

  /**
   * Saves (or replaces, by id) a draft and returns the new list. Throws if it could not be written. An edit
   * `by` the CLI first keeps the draft as it was, and is not made if that cannot be written.
   */
  save(draft: SavedDraft, expected?: string | null, by?: "cli"): SavedDraft[] {
    this.checkVersion(draft.id, expected);
    if (expected === null && draft.serverMessageId && this.drafts.some((existing) => existing.serverMessageId === draft.serverMessageId)) {
      throw new Error("This server draft already has a local copy. Run minimail draft list.");
    }
    this.keepBefore(draft, by);
    this.put(draft);
    return this.list();
  }

  /** The earlier versions of a draft that differ from how it is now, newest first. */
  versionsOf(id: string): DraftVersion[] {
    const current = this.drafts.find((draft) => draft.id === id);
    if (!current) return [];
    return this.versions.list(id).filter((version) => !sameDraftContent(version.draft, current));
  }

  /** What the page lists, for every draft that has earlier versions. */
  versionInfos(): Record<string, DraftVersionInfo[]> {
    return Object.fromEntries(
      this.drafts.flatMap((draft) => {
        const versions = this.versionsOf(draft.id);
        return versions.length > 0 ? [[draft.id, versions.map(draftVersionInfo)]] : [];
      }),
    );
  }

  /** Brings an earlier version back. What is there now is kept as a version first. */
  restore(id: string, versionId: string, expected?: string): { previous: SavedDraft; draft: SavedDraft } {
    this.checkVersion(id, expected);
    if (this.delivering.has(id)) throw new Error("This draft is being sent. It can no longer be changed.");
    const previous = this.drafts.find((draft) => draft.id === id);
    if (!previous) throw new Error("That draft is gone. It may have been sent or deleted.");
    const version = this.versions.list(id).find((candidate) => candidate.id === versionId);
    if (!version) throw new Error("That version of the draft is gone.");
    const savedAt = new Date(Math.max(Date.now(), (Date.parse(previous.savedAt) || 0) + 1)).toISOString();
    this.versions.keep(previous, "before-restore", savedAt);
    // The server's copy is the one the draft has now, not the one it had then.
    const draft: SavedDraft = { ...version.draft, savedAt, serverMessageId: previous.serverMessageId };
    this.put(draft);
    return { previous, draft };
  }

  /**
   * Drops the versions of drafts that are gone; `scheduled` are drafts waiting to be sent, which can come
   * back. Done at start, so that undoing a deletion finds them until then.
   */
  pruneVersions(scheduled: readonly string[] | null): void {
    if (this.unread || scheduled === null) return;
    try {
      this.versions.prune(new Set([...this.drafts.map((draft) => draft.id), ...scheduled]));
    } catch (error) {
      reportError("storage", "Could not remove the versions of drafts that are gone", error);
    }
  }

  private keepBefore(draft: SavedDraft, by: "cli" | undefined): void {
    const current = this.drafts.find((existing) => existing.id === draft.id);
    if (!current) return;
    if (by === "cli") {
      this.versions.keep(current, "before-cli", draft.savedAt, draft.savedAt);
    } else if (this.versions.cliSavedAt(draft.id) === current.savedAt && !sameDraftContent(current, draft)) {
      // Something else is saved over what the CLI wrote, for example by a composer opened before the edit.
      try {
        this.versions.keep(current, "cli", current.savedAt);
      } catch (error) {
        // What the person wrote is saved all the same.
        reportError("drafts", "Could not keep the version of a draft written via CLI", error);
      }
    }
  }

  private put(draft: SavedDraft): void {
    const next = [draft, ...this.drafts.filter((existing) => existing.id !== draft.id)]
      .sort(newestFirst)
      .slice(0, MAX_SAVED_DRAFTS);
    this.write(next);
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
    if (!existsSync(this.filePath)) return;
    this.unread = !this.cipher.isEncryptionAvailable();
    if (this.unread) return;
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
      this.unread = true;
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
