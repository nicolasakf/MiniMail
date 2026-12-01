import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import { createThreadLinkTable } from "./body-store";
import type { Cipher } from "./category-store";
import { reportError } from "./events";

/** A thread id can be a Message-ID, which names the sender's domain, so only its hash is a column. */
const hashOf = (thread: string): string => createHash("sha256").update(thread).digest("hex");

/** Stands in for the keychain when there is none: nothing then reaches the disk. */
const PLAIN: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, "utf8"),
  decryptString: (data) => data.toString("utf8"),
};

function memoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  createThreadLinkTable(db);
  return db;
}

/** One conversation that shows as part of another, by the thread ids the server gave them. */
export interface ThreadLink {
  account: string;
  /** The server's thread id of the conversation that joins. */
  thread: string;
  /** The server's thread id of the conversation it joins (the main one). */
  main: string;
  /** Epoch milliseconds. */
  at: number;
}

const storedSchema = z.object({ thread: z.string().min(1), main: z.string().min(1), at: z.number() });

/**
 * The conversations the person merged by hand, one row each in the mail database, with no cap. The
 * thread ids are encrypted with the OS keychain (the primary key is only their hash). Without a usable
 * file or encryption the links are kept in memory only.
 */
export class ThreadLinkTable {
  private readonly db: DatabaseSync;
  private readonly cipher: Cipher;
  /** True when links are written to disk. */
  readonly persistent: boolean;
  /** Removed accounts: a change still on its way must not bring their data back. */
  private readonly dropped = new Set<string>();
  /** Set on quit: a change still on its way must not reach a closed file. */
  private closed = false;

  constructor(database: DatabaseSync | null = null, cipher: Cipher = PLAIN) {
    this.persistent = database !== null && cipher.isEncryptionAvailable();
    this.db = this.persistent ? database! : memoryDatabase();
    this.cipher = this.persistent ? cipher : PLAIN;
  }

  close(): void {
    this.closed = true;
  }

  /** Every link. Small (made by hand), so it is read whole, once, and kept in memory by `ThreadLinks`. */
  all(): ThreadLink[] {
    return this.guard("Could not read the merged conversations", [], () => {
      const found = this.db.prepare("SELECT account, thread, data FROM thread_links").all() as {
        account: string;
        thread: string;
        data: Uint8Array;
      }[];
      return found.flatMap((row) => {
        const value = this.open(row);
        return value ? [{ account: row.account, ...value }] : [];
      });
    });
  }

  /**
   * Writes these links and removes the others, in one step. Rejects when it did not reach the table; the
   * failure is reported here first, so the caller only has to let it pass.
   */
  change(put: readonly ThreadLink[], remove: readonly ThreadLink[] = []): void {
    if (this.closed || put.some((link) => this.dropped.has(link.account))) return;
    try {
      const drop = this.db.prepare("DELETE FROM thread_links WHERE account = ? AND thread = ?");
      const write = this.db.prepare("INSERT OR REPLACE INTO thread_links (account, thread, data) VALUES (?, ?, ?)");
      this.db.exec("BEGIN");
      try {
        for (const link of remove) drop.run(link.account, hashOf(link.thread));
        for (const link of put) {
          const { thread, main, at } = link;
          write.run(link.account, hashOf(thread), this.cipher.encryptString(JSON.stringify({ thread, main, at })));
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      reportError("storage", "Could not save the merged conversations", error);
      throw error;
    }
  }

  dropAccount(account: string): void {
    this.dropped.add(account);
    this.guard("Could not forget the merged conversations of a removed account", undefined, () =>
      void this.db.prepare("DELETE FROM thread_links WHERE account = ?").run(account),
    );
  }

  private open(row: { account: string; thread: string; data: Uint8Array }): Omit<ThreadLink, "account"> | undefined {
    try {
      return storedSchema.parse(JSON.parse(this.cipher.decryptString(Buffer.from(row.data))));
    } catch (error) {
      // A link is the person's own work, but a row that cannot be read cannot be used; the conversations show apart again.
      reportError("storage", "A merged conversation could not be read; its conversations show apart again", error, { accountId: row.account });
      this.db.prepare("DELETE FROM thread_links WHERE account = ? AND thread = ?").run(row.account, row.thread);
      return undefined;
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
