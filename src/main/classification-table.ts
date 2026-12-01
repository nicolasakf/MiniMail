import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import { createClassificationTable } from "./body-store";
import type { Cipher, StoredClassification } from "./category-store";
import { reportError } from "./events";

const storedSchema = z.object({ categoryId: z.string().nullable(), probability: z.number(), at: z.number() });

/** A thread id can be a Message-ID, which names the sender's domain, so only its hash is stored. */
const hashOf = (thread: string): string => createHash("sha256").update(thread).digest("hex");

/** Stands in for the keychain when there is none: nothing then reaches the disk. */
const PLAIN: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, "utf8"),
  decryptString: (data) => data.toString("utf8"),
};

function memoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  createClassificationTable(db);
  return db;
}

/** A conversation's answer and where it is. `thread` is the hash in the table, not the thread id. */
export interface ClassificationRow {
  account: string;
  thread: string;
  value: StoredClassification;
}

/**
 * The category of each conversation, one row each in the mail database, with no cap. The answer is
 * encrypted with the OS keychain; `manual` (chosen by hand) is not. Without a usable file or
 * encryption the answers are kept in memory only.
 */
export class ClassificationTable {
  private readonly db: DatabaseSync;
  private readonly cipher: Cipher;
  /** True when answers are written to disk. */
  readonly persistent: boolean;
  /** Removed accounts: an answer still on its way must not bring their data back. */
  private readonly dropped = new Set<string>();
  /** Set on quit: an answer still on its way must not reach a closed file. */
  private closed = false;

  constructor(database: DatabaseSync | null = null, cipher: Cipher = PLAIN) {
    this.persistent = database !== null && cipher.isEncryptionAvailable();
    this.db = this.persistent ? database! : memoryDatabase();
    this.cipher = this.persistent ? cipher : PLAIN;
  }

  close(): void {
    this.closed = true;
  }

  get(account: string, thread: string): StoredClassification | undefined {
    return this.guard("Could not read a conversation's category", undefined, () => {
      const found = this.db
        .prepare("SELECT thread, manual, data FROM classifications WHERE account = ? AND thread = ?")
        .get(account, hashOf(thread)) as { thread: string; manual: number; data: Uint8Array } | undefined;
      return found ? this.open(account, found) : undefined;
    });
  }

  put(account: string, thread: string, value: StoredClassification): void {
    if (this.dropped.has(account)) return;
    this.guard("Could not save a conversation's category", undefined, () => this.write(account, hashOf(thread), value));
  }

  /** Forgets one conversation's answer (taking back a merge that had copied a hand-picked one to it). */
  remove(account: string, thread: string): void {
    this.guard("Could not forget a conversation's category", undefined, () =>
      void this.db.prepare("DELETE FROM classifications WHERE account = ? AND thread = ?").run(account, hashOf(thread)),
    );
  }

  /**
   * Writes many at once and syncs them to the disk, for taking over a file's answers: true only when all
   * of them are there, so the caller knows its copy can go. A choice made by hand is not replaced by an
   * automatic answer.
   */
  putAll(entries: readonly { account: string; thread: string; value: StoredClassification }[]): boolean {
    return this.guard("Could not move the categories into the mail database", false, () => {
      this.transaction(() => {
        const byHand = this.db.prepare("SELECT 1 FROM classifications WHERE account = ? AND thread = ? AND manual = 1");
        for (const entry of entries) {
          const hash = hashOf(entry.thread);
          if (entry.value.manual || !byHand.get(entry.account, hash)) this.write(entry.account, hash, entry.value);
        }
      });
      if (this.persistent) this.db.exec("PRAGMA wal_checkpoint(FULL)");
      return true;
    });
  }

  /** Every stored answer. Reads the whole table: for changes to the categories, not for lists. */
  all(): ClassificationRow[] {
    return this.guard("Could not read the saved categories", [], () => {
      const found = this.db.prepare("SELECT account, thread, manual, data FROM classifications").all() as {
        account: string;
        thread: string;
        manual: number;
        data: Uint8Array;
      }[];
      return found.flatMap((row) => {
        const value = this.open(row.account, row);
        return value ? [{ account: row.account, thread: row.thread, value }] : [];
      });
    });
  }

  /** Replaces and removes rows that `all` answered with. */
  change(replaced: readonly ClassificationRow[], removed: readonly ClassificationRow[] = []): void {
    this.guard("Could not change the saved categories", undefined, () => {
      const drop = this.db.prepare("DELETE FROM classifications WHERE account = ? AND thread = ?");
      this.transaction(() => {
        for (const row of replaced) this.write(row.account, row.thread, row.value);
        for (const row of removed) drop.run(row.account, row.thread);
      });
    });
  }

  /** Forgets the classifier's answers; what the person chose by hand stays. */
  clearAutomatic(): void {
    this.guard("Could not forget the saved categories", undefined, () => void this.db.prepare("DELETE FROM classifications WHERE manual = 0").run());
  }

  dropAccount(account: string): void {
    this.dropped.add(account);
    this.guard("Could not forget the categories of a removed account", undefined, () =>
      void this.db.prepare("DELETE FROM classifications WHERE account = ?").run(account),
    );
  }

  private write(account: string, hash: string, value: StoredClassification): void {
    const { manual, ...rest } = value;
    this.db
      .prepare("INSERT OR REPLACE INTO classifications (account, thread, manual, data) VALUES (?, ?, ?, ?)")
      .run(account, hash, manual ? 1 : 0, this.cipher.encryptString(JSON.stringify(rest)));
  }

  private open(account: string, row: { thread: string; manual: number; data: Uint8Array }): StoredClassification | undefined {
    try {
      const value = storedSchema.parse(JSON.parse(this.cipher.decryptString(Buffer.from(row.data))));
      return row.manual === 1 ? { ...value, manual: true } : value;
    } catch (error) {
      reportError("storage", "A saved category could not be read; the conversation is sorted again", error, { accountId: account });
      this.db.prepare("DELETE FROM classifications WHERE account = ? AND thread = ?").run(account, row.thread);
      return undefined;
    }
  }

  private transaction(run: () => void): void {
    this.db.exec("BEGIN");
    try {
      run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private guard<T>(title: string, fallback: T, run: () => T): T {
    if (this.closed) return fallback;
    try {
      return run();
    } catch (error) {
      reportError("storage", title, error);
      return fallback;
    }
  }
}
