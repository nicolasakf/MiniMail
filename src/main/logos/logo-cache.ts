import { existsSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import type { Cipher } from "../category-store";
import { reportError } from "../events";
import { NewerFileError } from "../migrate";

const MAX_ENTRIES = 500;

export interface CachedLogo {
  /** A `data:` URL, or null when the lookup found nothing (remembered so it is not repeated). */
  dataUrl: string | null;
  /** Epoch ms after which the entry is stale. */
  expires: number;
}

const entrySchema = z.object({
  dataUrl: z.string().startsWith("data:image/").nullable(),
  expires: z.number(),
});
const rowSchema = entrySchema.extend({ key: z.string() });

/**
 * Icons found so far, kept between launches in the `logos` table of the mail database. The set of
 * domains is a list of who writes to the user, so each row is encrypted whole with the OS keychain, key
 * included, and nothing is written when that is unavailable. People are keyed by a hash of their
 * address, never the address itself.
 */
export class LogoCache {
  private readonly entries = new Map<string, CachedLogo & { id: number | null }>();
  private readonly db: DatabaseSync | null;
  private closed = false;

  constructor(
    database: DatabaseSync | null,
    private readonly cipher: Cipher,
  ) {
    this.db = database && cipher.isEncryptionAvailable() ? database : null;
    this.load();
  }

  /** The entry, or undefined when unknown or stale. */
  get(key: string, now: number): CachedLogo | undefined {
    const entry = this.entries.get(key);
    return entry && entry.expires > now ? { dataUrl: entry.dataUrl, expires: entry.expires } : undefined;
  }

  set(key: string, entry: CachedLogo): void {
    this.write("Could not save a logo", () => {
      this.drop(key);
      let id: number | null = null;
      if (this.db) {
        const data = this.cipher.encryptString(JSON.stringify({ key, ...entry }));
        id = Number(this.db.prepare("INSERT INTO logos (data) VALUES (?)").run(data).lastInsertRowid);
      }
      this.entries.set(key, { ...entry, id });
      // Oldest first: a Map iterates in insertion order.
      while (this.entries.size > MAX_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.drop(oldest);
      }
    });
  }

  /** Forgets everything (used when the user turns lookups off). */
  clear(): void {
    this.entries.clear();
    this.write("Could not clear the logo cache", () => void this.db?.exec("DELETE FROM logos"));
  }

  /** Whether entries are written to disk. */
  get persistent(): boolean {
    return this.db !== null;
  }

  close(): void {
    this.closed = true;
  }

  private drop(key: string): void {
    const held = this.entries.get(key);
    if (!held) return;
    if (held.id !== null) this.db?.prepare("DELETE FROM logos WHERE id = ?").run(held.id);
    this.entries.delete(key);
  }

  private write(title: string, run: () => void): void {
    if (this.closed) return;
    try {
      run();
    } catch (error) {
      reportError("storage", title, error);
    }
  }

  private load(): void {
    const db = this.db;
    if (!db) return;
    try {
      const rows = db.prepare("SELECT id, data FROM logos ORDER BY id").all() as { id: number; data: Uint8Array }[];
      let unreadable: unknown;
      for (const row of rows) {
        try {
          const { key, ...entry } = rowSchema.parse(JSON.parse(this.cipher.decryptString(Buffer.from(row.data))));
          this.entries.set(key, { ...entry, id: row.id });
        } catch (error) {
          // expected: reported below, once for all rows.
          // It is looked up again; reported once below, since a keychain change makes every row unreadable.
          unreadable = error;
          db.prepare("DELETE FROM logos WHERE id = ?").run(row.id);
        }
      }
      if (unreadable) reportError("storage", "Some saved logos could not be read; they will be looked up again", unreadable);
    } catch (error) {
      reportError("storage", "Could not read the logo cache; it will be rebuilt", error);
    }
  }
}

/** Version 1 may hold failures from a page-size bug; version 2 does not. The table replaced the file after it. */
const FILE_VERSION = 2;
const fileSchema = z.object({ version: z.number().int().positive(), data: z.string() });

/**
 * Moves the logos of `logos.json`, where they were kept before the database, into the cache and removes
 * the file. The file stays when the cache cannot write to disk, or when a newer app wrote it.
 */
export function importLogoFile(filePath: string, cipher: Cipher, cache: LogoCache): void {
  if (!existsSync(filePath) || !cache.persistent) return;
  let entries: [string, CachedLogo][];
  try {
    const file = fileSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
    if (file.version > FILE_VERSION) throw new NewerFileError(file.version, FILE_VERSION);
    const payload = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(cipher.decryptString(Buffer.from(file.data, "base64"))));
    entries = Object.entries(payload).flatMap(([key, value]): [string, CachedLogo][] => {
      const parsed = entrySchema.safeParse(value);
      // Version 1 to 2: its "nothing found" answers are dropped, so those senders are asked again.
      return parsed.success && (file.version > 1 || parsed.data.dataUrl !== null) ? [[key, parsed.data]] : [];
    });
  } catch (error) {
    if (error instanceof NewerFileError) {
      reportError("storage", "The logo cache was written by a newer MiniMail; it is not used and not changed", error);
      return;
    }
    reportError("storage", "Could not read the logo cache; it will be rebuilt", error);
    rmSync(filePath, { force: true });
    return;
  }
  for (const [key, entry] of entries) {
    cache.set(key, entry);
    // Not written (it was reported): keep the file and try again next start.
    if (!cache.get(key, -Infinity)) return;
  }
  rmSync(filePath, { force: true });
}
