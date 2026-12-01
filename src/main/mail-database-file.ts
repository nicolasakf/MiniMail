import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { reportError } from "./events";

export const MAIL_DATABASE = "mail.sqlite";
/** Its name while it held only the text of messages. */
export const OLD_MAIL_DATABASE = "message-text.sqlite";

/**
 * Where the mail database is, renaming a file saved under its old name first. Leaving write-ahead mode
 * folds the `-wal` file into the database, so only the one file has to move (the store turns the mode on
 * again when it opens). If the file cannot be renamed the old path is answered, so nothing saved is
 * missing, and the rename is tried again at the next start.
 */
export function mailDatabasePath(folder: string): string {
  const path = join(folder, MAIL_DATABASE);
  const old = join(folder, OLD_MAIL_DATABASE);
  if (existsSync(path) || !existsSync(old)) return path;
  try {
    const db = new DatabaseSync(old);
    try {
      const mode = db.prepare("PRAGMA journal_mode = DELETE").get() as { journal_mode: string };
      if (mode.journal_mode !== "delete") throw new Error(`The file is still in ${mode.journal_mode} mode`);
    } finally {
      db.close();
    }
    renameSync(old, path);
    return path;
  } catch (error) {
    reportError("storage", "Could not rename the saved mail file; it is used under its old name", error);
    return old;
  }
}
