import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import type { Snooze, SnoozeTarget } from "@shared/snooze";

import { createSnoozeTable } from "./body-store";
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
  createSnoozeTable(db);
  return db;
}

const storedSchema = z.object({
  threadId: z.string().min(1),
  at: z.number(),
  until: z.number(),
  newest: z.number(),
  awaiting: z.boolean(),
  firedAt: z.number().nullable(),
  seenAt: z.number().nullable(),
});

/**
 * The snoozed conversations, one row each in the mail database, with no cap. The thread ids are encrypted with the
 * OS keychain (the primary key is only their hash). Without a usable file or encryption they are kept in memory only.
 */
export class SnoozeTable {
  private readonly db: DatabaseSync;
  private readonly cipher: Cipher;
  /** Removed accounts: a change still on its way must not bring their data back. */
  private readonly dropped = new Set<string>();
  /** Set on quit: a change still on its way must not reach a closed file. */
  private closed = false;

  constructor(database: DatabaseSync | null = null, cipher: Cipher = PLAIN) {
    const persistent = database !== null && cipher.isEncryptionAvailable();
    this.db = persistent ? database! : memoryDatabase();
    this.cipher = persistent ? cipher : PLAIN;
  }

  close(): void {
    this.closed = true;
  }

  /** Every record. Few (made by hand), so they are read once and kept in memory by `Snoozes`. */
  all(): Snooze[] {
    return this.guard("Could not read the snoozed conversations", [], () => {
      const found = this.db.prepare("SELECT account, thread, data FROM snoozes").all() as { account: string; thread: string; data: Uint8Array }[];
      return found.flatMap((row) => {
        const value = this.open(row);
        return value ? [{ accountId: row.account, ...value }] : [];
      });
    });
  }

  /** Removes these records and writes the others, in one step. A failure is reported here and rethrown. */
  change(put: readonly Snooze[], remove: readonly SnoozeTarget[] = []): void {
    if (this.closed) return;
    try {
      const drop = this.db.prepare("DELETE FROM snoozes WHERE account = ? AND thread = ?");
      const write = this.db.prepare("INSERT OR REPLACE INTO snoozes (account, thread, data) VALUES (?, ?, ?)");
      this.db.exec("BEGIN");
      try {
        for (const target of remove) drop.run(target.accountId, hashOf(target.threadId));
        for (const { accountId, ...value } of put) {
          if (this.dropped.has(accountId)) continue;
          write.run(accountId, hashOf(value.threadId), this.cipher.encryptString(JSON.stringify(value)));
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      reportError("storage", "Could not save the snoozed conversations", error);
      throw error;
    }
  }

  dropAccount(account: string): void {
    this.dropped.add(account);
    this.guard("Could not forget the snoozed conversations of a removed account", undefined, () =>
      void this.db.prepare("DELETE FROM snoozes WHERE account = ?").run(account),
    );
  }

  private open(row: { account: string; thread: string; data: Uint8Array }): Omit<Snooze, "accountId"> | undefined {
    try {
      return storedSchema.parse(JSON.parse(this.cipher.decryptString(Buffer.from(row.data))));
    } catch (error) {
      // A reminder that cannot be read cannot be kept; its conversation shows in the list again.
      reportError("storage", "A snoozed conversation could not be read; it shows in the list again", error, { accountId: row.account });
      this.db.prepare("DELETE FROM snoozes WHERE account = ? AND thread = ?").run(row.account, row.thread);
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
