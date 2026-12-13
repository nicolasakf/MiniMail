import { DatabaseSync } from "node:sqlite";

import { MAIL_WINDOW } from "@shared/mail-window";
import { parseMessageId } from "@shared/ids";
import type { MailFolder, MessageSummary } from "@shared/types";

import { createPreviewFailureTable } from "./body-store";
import type { Cipher } from "./category-store";
import { reportError } from "./events";
import type { CachedFolder, DeltaState, HistoryMark, MailboxState, RowRef, SummaryStore } from "./providers/summary-cache";

/** How many of a folder's newest rows `load` answers with: the list window and a little headroom. */
const LOADED = MAIL_WINDOW + 100;

interface Held {
  row: MessageSummary;
  /** What was encrypted last, so an unchanged row is not written again on every refresh. */
  json: string;
}

/** Cheap shape check for rows read back from disk; the table is ours, this only catches drift. */
function looksLikeSummary(value: unknown): value is MessageSummary {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  const from = row["from"] as Record<string, unknown> | undefined;
  return (
    typeof row["id"] === "string" &&
    typeof row["accountId"] === "string" &&
    typeof row["threadId"] === "string" &&
    typeof row["subject"] === "string" &&
    typeof row["date"] === "string" &&
    typeof row["unread"] === "boolean" &&
    typeof from === "object" &&
    from !== null &&
    typeof from["email"] === "string"
  );
}

/** A message whose preview a sort asked for and did not get: how many times, and when last. */
export interface PreviewFailure {
  attempts: number;
  at: number;
}

const nativeOf = (row: MessageSummary): string => parseMessageId(row.id)?.nativeId ?? row.id;
const dateOf = (row: MessageSummary): number => Date.parse(row.date) || 0;
const placeKey = (account: string, folder: string): string => `${account}\u0000${folder}`;

/** Stands in for the keychain when there is none: nothing then reaches the disk (see `RowStore`). */
const PLAIN: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, "utf8"),
  decryptString: (data) => data.toString("utf8"),
};

function memoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE rows (account TEXT, folder TEXT, native TEXT, date INTEGER, data BLOB, PRIMARY KEY (account, folder, native)) WITHOUT ROWID");
  db.exec("CREATE INDEX rows_date ON rows (account, folder, date)");
  db.exec(
    "CREATE TABLE folders (account TEXT, folder TEXT, validity TEXT, delta BLOB, complete INTEGER NOT NULL DEFAULT 0, top TEXT NOT NULL DEFAULT '', PRIMARY KEY (account, folder)) WITHOUT ROWID",
  );
  createPreviewFailureTable(db);
  return db;
}

/**
 * Every message the app has listed, one row each, with no cap on how many: the list's data (sender,
 * subject, preview, flags), encrypted with the OS keychain. It shares the saved text's SQLite file.
 * The columns that are not encrypted hold ids and dates. Without encryption or a usable file the rows
 * are kept in memory only.
 *
 * Rows read once stay in memory, which is what the search runs over (`all`).
 */
export class RowStore {
  onChange?: () => void;
  private readonly db: DatabaseSync;
  private readonly cipher: Cipher;
  private readonly held = new Map<string, Map<string, Held>>();
  /** Removed accounts: a list still in flight must not write their data back. */
  private readonly dropped = new Set<string>();
  /** True when rows are written to disk. */
  readonly persistent: boolean;
  /**
   * Where each conversation's messages are, read the first time one is asked for. It only ever gains
   * places: a lookup checks that each is still there.
   */
  private threads: Map<string, Set<string>> | null = null;
  private threadsRead: Promise<void> | null = null;
  /** Folders found with a preview on every row, until a row without one is written there. */
  private readonly previewed = new Set<string>();
  /** Set on quit: a download still in flight must not reach a closed file. */
  private closed = false;

  constructor(database: DatabaseSync | null, cipher: Cipher) {
    this.persistent = database !== null && cipher.isEncryptionAvailable();
    this.db = this.persistent ? database! : memoryDatabase();
    this.cipher = this.persistent ? cipher : PLAIN;
  }

  close(): void {
    this.closed = true;
  }

  /** The view one account's provider reads and writes. */
  forAccount(accountId: string): SummaryStore {
    return {
      load: (folder) => this.load(accountId, folder),
      save: (folder, value) => this.save(accountId, folder, value),
      row: (folder, nativeId) => this.row(accountId, folder, nativeId),
      index: (folder) => this.index(accountId, folder),
      put: (folder, rows) => this.put(accountId, folder, rows),
      remove: (folder, nativeIds) => this.remove(accountId, folder, nativeIds),
      partial: (folder) => this.partial(accountId, folder),
      mark: (folder) => this.mark(accountId, folder),
      setMark: (folder, mark) => this.setMark(accountId, folder, mark),
      mailbox: (folder, key) => this.mailbox(accountId, folder, key),
      setMailbox: (folder, key, state) => this.setMailbox(accountId, folder, key, state),
      mailboxes: (folder) => this.mailboxes(accountId, folder),
    };
  }

  load(account: string, folder: MailFolder): CachedFolder | undefined {
    return this.guard("Could not read the saved mail list", account, undefined, () => {
      const meta = this.db.prepare("SELECT validity, delta FROM folders WHERE account = ? AND folder = ?").get(account, folder) as
        | { validity: string; delta: Uint8Array | null }
        | undefined;
      if (!meta) return undefined;
      const ids = this.db
        .prepare("SELECT native FROM rows WHERE account = ? AND folder = ? ORDER BY date DESC LIMIT ?")
        .all(account, folder, LOADED) as { native: string }[];
      const messages = ids.flatMap(({ native }) => this.row(account, folder, native) ?? []);
      return { uidValidity: meta.validity, messages, delta: this.readDelta(meta.delta) };
    });
  }

  save(account: string, folder: MailFolder, value: CachedFolder): void {
    if (this.dropped.has(account)) return;
    this.guard("Could not save the mail list", account, undefined, () => {
      const delta = value.delta ? this.cipher.encryptString(JSON.stringify(value.delta)) : null;
      this.transaction(() => {
        this.db
          .prepare(
            "INSERT INTO folders (account, folder, validity, delta) VALUES (?, ?, ?, ?) ON CONFLICT (account, folder) DO UPDATE SET validity = excluded.validity, delta = excluded.delta",
          )
          .run(account, folder, value.uidValidity, delta);
        this.write(account, folder, value.messages);
      });
    });
  }

  put(account: string, folder: MailFolder, rows: readonly MessageSummary[]): void {
    if (this.dropped.has(account) || rows.length === 0) return;
    this.guard("Could not save the mail list", account, undefined, () => this.transaction(() => this.write(account, folder, rows)));
  }

  row(account: string, folder: MailFolder | string, nativeId: string): MessageSummary | undefined {
    const known = this.held.get(placeKey(account, folder))?.get(nativeId);
    if (known) return known.row;
    return this.read(account, folder, nativeId, true);
  }

  private read(account: string, folder: string, nativeId: string, keep: boolean): MessageSummary | undefined {
    return this.guard("Could not read a saved message row", account, undefined, () => {
      const found = this.db.prepare("SELECT data FROM rows WHERE account = ? AND folder = ? AND native = ?").get(account, folder, nativeId) as
        | { data: Uint8Array }
        | undefined;
      return found ? this.open(account, folder, nativeId, found.data, keep) : undefined;
    });
  }

  index(account: string, folder: MailFolder): RowRef[] {
    return this.guard("Could not read the saved mail list", account, [], () =>
      (this.db.prepare("SELECT native, date FROM rows WHERE account = ? AND folder = ?").all(account, folder) as { native: string; date: number }[]).map(
        ({ native, date }) => ({ nativeId: native, date }),
      ),
    );
  }

  /** Whether this folder was ever listed, so its newest mail is stored. */
  listed(account: string, folder: MailFolder): boolean {
    return this.guard("Could not read the saved mail list", account, false, () =>
      Boolean(this.db.prepare("SELECT 1 FROM folders WHERE account = ? AND folder = ?").get(account, folder)),
    );
  }

  /** The dates of a folder's newest `limit` rows from before `before`, newest first. */
  dates(account: string, folder: MailFolder, before: number, limit: number): number[] {
    return this.guard("Could not read the saved mail list", account, [], () =>
      (
        this.db.prepare("SELECT date FROM rows WHERE account = ? AND folder = ? AND date < ? ORDER BY date DESC LIMIT ?").all(account, folder, before, limit) as {
          date: number;
        }[]
      ).map(({ date }) => date),
    );
  }

  /**
   * A folder's rows with `from <= date < to`, newest first, opened in batches that yield like `all`.
   * Those read only for this are not kept, so paging far back does not leave them in memory.
   */
  async between(account: string, folder: MailFolder, from: number, to: number): Promise<MessageSummary[]> {
    const ids = this.guard("Could not read the saved mail list", account, [], () =>
      this.db.prepare("SELECT native FROM rows WHERE account = ? AND folder = ? AND date >= ? AND date < ? ORDER BY date DESC").all(account, folder, from, to) as {
        native: string;
      }[],
    );
    const found: MessageSummary[] = [];
    const held = this.held.get(placeKey(account, folder));
    let opened = 0;
    for (const { native } of ids) {
      const known = held?.get(native);
      const row = known?.row ?? this.read(account, folder, native, false);
      if (row) found.push(row);
      if (!known && ++opened % 500 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return found;
  }

  remove(account: string, folder: MailFolder, nativeIds: readonly string[]): void {
    if (nativeIds.length === 0) return;
    this.guard("Could not forget saved message rows", account, undefined, () => {
      const drop = this.db.prepare("DELETE FROM rows WHERE account = ? AND folder = ? AND native = ?");
      const forget = this.db.prepare("DELETE FROM preview_failures WHERE account = ? AND folder = ? AND native = ?");
      const held = this.held.get(placeKey(account, folder));
      this.transaction(() => {
        for (const nativeId of nativeIds) {
          drop.run(account, folder, nativeId);
          forget.run(account, folder, nativeId);
          held?.delete(nativeId);
          this.onChange?.();
        }
      });
    });
  }

  previewFailure(account: string, folder: string, nativeId: string): PreviewFailure | undefined {
    return this.guard("Could not read which previews failed", account, undefined, () => {
      const found = this.db
        .prepare("SELECT attempts, failed FROM preview_failures WHERE account = ? AND folder = ? AND native = ?")
        .get(account, folder, nativeId) as { attempts: number; failed: number } | undefined;
      return found ? { attempts: found.attempts, at: found.failed } : undefined;
    });
  }

  /** Counts one more failure and answers how many there are now. */
  addPreviewFailure(account: string, folder: string, nativeId: string, at: number): number {
    if (this.dropped.has(account)) return 0;
    return this.guard("Could not save which previews failed", account, 0, () => {
      this.db
        .prepare(
          "INSERT INTO preview_failures (account, folder, native, attempts, failed) VALUES (?, ?, ?, 1, ?) ON CONFLICT (account, folder, native) DO UPDATE SET attempts = attempts + 1, failed = excluded.failed",
        )
        .run(account, folder, nativeId, at);
      return this.previewFailure(account, folder, nativeId)?.attempts ?? 0;
    });
  }

  clearPreviewFailure(account: string, folder: string, nativeId: string): void {
    this.guard("Could not forget a failed preview", account, undefined, () =>
      void this.db.prepare("DELETE FROM preview_failures WHERE account = ? AND folder = ? AND native = ?").run(account, folder, nativeId),
    );
  }

  /** Every preview is due again: a new sort tries them afresh. */
  clearPreviewFailures(): void {
    this.guard("Could not forget the failed previews", "", undefined, () => void this.db.prepare("DELETE FROM preview_failures").run());
  }

  mark(account: string, folder: MailFolder): HistoryMark | undefined {
    return this.guard("Could not read how far the history was downloaded", account, undefined, () => {
      const found = this.db.prepare("SELECT complete, top FROM folders WHERE account = ? AND folder = ?").get(account, folder) as
        | { complete: number; top: string }
        | undefined;
      return found ? { complete: found.complete === 1, top: found.top } : undefined;
    });
  }

  /** `null` forgets the mark, so the next download compares every id again. A folder never saved gets none. */
  setMark(account: string, folder: MailFolder, mark: HistoryMark | null): void {
    if (this.dropped.has(account)) return;
    this.guard("Could not save how far the history was downloaded", account, undefined, () => {
      this.db
        .prepare("UPDATE folders SET complete = ?, top = ? WHERE account = ? AND folder = ?")
        .run(mark?.complete ? 1 : 0, mark?.top ?? "", account, folder);
    });
  }

  // An extra mailbox has a row of its own in `folders`, named `<folder>/<key>`; its messages are rows of the folder.
  mailbox(account: string, folder: MailFolder, key: string): MailboxState | undefined {
    return this.guard("Could not read the saved mail list", account, undefined, () => {
      const found = this.db.prepare("SELECT validity, complete, top FROM folders WHERE account = ? AND folder = ?").get(account, `${folder}/${key}`) as
        | { validity: string; complete: number; top: string }
        | undefined;
      return found ? { uidValidity: found.validity, complete: found.complete === 1, top: found.top } : undefined;
    });
  }

  setMailbox(account: string, folder: MailFolder, key: string, state: MailboxState | null): void {
    if (this.dropped.has(account)) return;
    this.guard("Could not save the mail list", account, undefined, () => {
      if (!state) {
        this.db.prepare("DELETE FROM folders WHERE account = ? AND folder = ?").run(account, `${folder}/${key}`);
        return;
      }
      this.db
        .prepare(
          "INSERT INTO folders (account, folder, validity, complete, top) VALUES (?, ?, ?, ?, ?) ON CONFLICT (account, folder) DO UPDATE SET validity = excluded.validity, complete = excluded.complete, top = excluded.top",
        )
        .run(account, `${folder}/${key}`, state.uidValidity, state.complete ? 1 : 0, state.top);
    });
  }

  mailboxes(account: string, folder: MailFolder): string[] {
    return this.guard("Could not read the saved mail list", account, [], () =>
      (this.db.prepare("SELECT folder FROM folders WHERE account = ? AND folder LIKE ?").all(account, `${folder}/%`) as { folder: string }[]).map(
        (row) => row.folder.slice(folder.length + 1),
      ),
    );
  }

  /** Every stored row of these folders, opened in small batches that yield, so a long history never freezes the app. */
  async all(accounts: readonly string[], folders: readonly MailFolder[]): Promise<MessageSummary[]> {
    const found: MessageSummary[] = [];
    for (const account of accounts) {
      for (const folder of folders) {
        const ids = this.index(account, folder);
        const held = this.held.get(placeKey(account, folder));
        let opened = 0;
        for (const { nativeId } of ids) {
          const known = held?.get(nativeId);
          const row = known?.row ?? this.row(account, folder, nativeId);
          if (row) found.push(row);
          if (!known && ++opened % 500 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    }
    return found;
  }

  /**
   * Visits every stored row of these folders without keeping the ones read only for this, for work that
   * needs a few fields of each message (the address book). Yields like `all`.
   */
  async scan(accounts: readonly string[], folders: readonly MailFolder[], visit: (row: MessageSummary) => void): Promise<void> {
    let opened = 0;
    for (const account of accounts) {
      for (const folder of folders) {
        const held = this.held.get(placeKey(account, folder));
        for (const { nativeId } of this.index(account, folder)) {
          const known = held?.get(nativeId);
          const row = known?.row ?? this.read(account, folder, nativeId, false);
          if (row) visit(row);
          if (!known && ++opened % 500 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    }
  }

  /** The ids of a folder's rows saved without a preview, newest first. Yields like `all`, and keeps nothing. */
  async partial(account: string, folder: MailFolder): Promise<string[]> {
    const key = placeKey(account, folder);
    if (this.previewed.has(key)) return [];
    const ids = this.guard("Could not read the saved mail list", account, [], () =>
      this.db.prepare("SELECT native FROM rows WHERE account = ? AND folder = ? ORDER BY date DESC").all(account, folder) as { native: string }[],
    );
    // Marked before the reading, so a row written meanwhile takes the mark away again.
    this.previewed.add(key);
    const found: string[] = [];
    const held = this.held.get(key);
    let opened = 0;
    for (const { native } of ids) {
      const known = held?.get(native);
      const row = known?.row ?? this.read(account, folder, native, false);
      if (row?.partial) found.push(native);
      if (!known && ++opened % 500 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (found.length > 0) this.previewed.delete(key);
    return found;
  }

  /** Every stored message of one conversation in these folders, however old. */
  async conversation(account: string, threadId: string, folders: readonly MailFolder[]): Promise<MessageSummary[]> {
    await this.readThreads();
    const places = this.threads?.get(placeKey(account, threadId)) ?? [];
    const found: MessageSummary[] = [];
    for (const place of places) {
      const [folder, native] = place.split("\u0000") as [MailFolder, string];
      if (!folders.includes(folder)) continue;
      const row = this.held.get(placeKey(account, folder))?.get(native)?.row ?? this.read(account, folder, native, false);
      if (row?.threadId === threadId) found.push(row);
    }
    return found;
  }

  private readThreads(): Promise<void> {
    this.threadsRead ??= (async () => {
      // Made first, so rows written while the stored ones are read are noted too.
      this.threads = new Map();
      const places = this.guard("Could not read the saved mail list", "", [], () =>
        this.db.prepare("SELECT DISTINCT account, folder FROM rows").all() as { account: string; folder: MailFolder }[],
      );
      let opened = 0;
      for (const { account, folder } of places) {
        const held = this.held.get(placeKey(account, folder));
        for (const { nativeId } of this.index(account, folder)) {
          const known = held?.get(nativeId);
          const row = known?.row ?? this.read(account, folder, nativeId, false);
          if (row) this.note(account, folder, row);
          if (!known && ++opened % 500 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    })();
    return this.threadsRead;
  }

  private note(account: string, folder: MailFolder, row: MessageSummary): void {
    if (!this.threads) return;
    const key = placeKey(account, row.threadId);
    let places = this.threads.get(key);
    if (!places) this.threads.set(key, (places = new Set()));
    places.add(placeKey(folder, nativeOf(row)));
  }

  /** Forgets everything held for a removed account. */
  dropAccount(account: string): void {
    this.dropped.add(account);
    this.onChange?.();
    this.guard("Could not forget the mail list of a removed account", account, undefined, () => {
      this.db.prepare("DELETE FROM rows WHERE account = ?").run(account);
      this.db.prepare("DELETE FROM folders WHERE account = ?").run(account);
      this.db.prepare("DELETE FROM preview_failures WHERE account = ?").run(account);
    });
    for (const key of this.held.keys()) if (key.startsWith(`${account}\u0000`)) this.held.delete(key);
  }

  private write(account: string, folder: MailFolder, rows: readonly MessageSummary[]): void {
    const key = placeKey(account, folder);
    let held = this.held.get(key);
    if (!held) this.held.set(key, (held = new Map()));
    const insert = this.db.prepare("INSERT OR REPLACE INTO rows (account, folder, native, date, data) VALUES (?, ?, ?, ?, ?)");
    for (const row of rows) {
      const native = nativeOf(row);
      const json = JSON.stringify(row);
      if (held.get(native)?.json === json) continue;
      insert.run(account, folder, native, dateOf(row), this.cipher.encryptString(json));
      held.set(native, { row, json });
      this.onChange?.();
      this.note(account, folder, row);
      if (row.partial) this.previewed.delete(key);
    }
  }

  private open(account: string, folder: string, nativeId: string, data: Uint8Array, keep: boolean): MessageSummary | undefined {
    try {
      const json = this.cipher.decryptString(Buffer.from(data));
      const row = JSON.parse(json) as unknown;
      if (!looksLikeSummary(row)) throw new Error("A saved message row does not have the expected shape");
      if (!keep) return row;
      const key = placeKey(account, folder);
      let held = this.held.get(key);
      if (!held) this.held.set(key, (held = new Map()));
      held.set(nativeId, { row, json });
      return row;
    } catch (error) {
      // The row is only a copy of the server's: it is dropped, and the history download fetches it again.
      reportError("storage", "A saved message row could not be read and is downloaded again", error, { accountId: account });
      this.db.prepare("DELETE FROM rows WHERE account = ? AND folder = ? AND native = ?").run(account, folder, nativeId);
      this.db.prepare("UPDATE folders SET complete = 0, top = '' WHERE account = ? AND folder = ?").run(account, folder);
      return undefined;
    }
  }

  private readDelta(data: Uint8Array | null): DeltaState | undefined {
    if (!data) return undefined;
    try {
      const value = JSON.parse(this.cipher.decryptString(Buffer.from(data))) as Partial<DeltaState>;
      return typeof value.link === "string" && typeof value.syncedAt === "number" ? (value as DeltaState) : undefined;
    } catch {
      // expected: a feed position that does not read back is dropped alone: the folder starts a new feed.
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
      // What was held may not match the file any more.
      this.held.clear();
      throw error;
    }
  }

  /** The saved rows are a copy of the server's: a failure is recorded and the app carries on without them. */
  private guard<T>(title: string, accountId: string, fallback: T, run: () => T): T {
    if (this.closed) return fallback;
    try {
      return run();
    } catch (error) {
      reportError("storage", title, error, { accountId });
      return fallback;
    }
  }
}
