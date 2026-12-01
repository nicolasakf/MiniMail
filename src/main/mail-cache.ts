import { existsSync, readFileSync, rmSync } from "node:fs";

import { z } from "zod";

import type { MailFolder, MessageSummary } from "@shared/types";

import type { Cipher } from "./category-store";
import { reportError } from "./events";
import { migrate, NewerFileError, type Migration } from "./migrate";
import type { RowStore } from "./row-store";

/**
 * `mail-cache.json` is where the lists were kept before they moved into SQLite (`row-store.ts`). This
 * reads a file of any older version, once, moves its rows into the store and removes it. A change to
 * `MessageSummary` now needs a step in `body-store.ts`, not here.
 */
const VERSION = 3;

/** Rows as older versions saved them: only what the steps below touch is described. */
const storedSchema = z.object({
  accounts: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({ uidValidity: z.string(), messages: z.array(z.record(z.string(), z.unknown())) }),
    ),
  ),
});

/** Applies a change to every saved row, leaving the rest of the file as it is. */
function mapRows(payload: unknown, change: (row: Record<string, unknown>) => Record<string, unknown>): unknown {
  const stored = storedSchema.parse(payload);
  return {
    accounts: Object.fromEntries(
      Object.entries(stored.accounts).map(([accountId, folders]) => [
        accountId,
        Object.fromEntries(
          Object.entries(folders).map(([folder, copy]) => [folder, { ...copy, messages: copy.messages.map(change) }]),
        ),
      ]),
    ),
  };
}

/** Keyed by the version a step upgrades from (1 turns a version 1 payload into version 2). */
const MIGRATIONS: Record<number, Migration> = {
  // 1 to 2: version 1 saved every row without its List-Unsubscribe / List-Id (they were read from
  // the wrong place). Dropping the field keeps the row and makes the next list read just those
  // headers for it (the `legacy` pass in providers/imap.ts), not download the preview again.
  1: (payload) => mapRows(payload, (row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "unsubscribe"))),
  // 2 to 3: version 3 lets an Outlook folder remember where it stands in Graph's change feed
  // (`delta`). A version 2 copy has none, and none is what a folder without a feed looks like: the
  // saved rows stay and paint at once, and the next list starts the feed from them.
  2: (payload) => payload,
};
/** Cheap shape check for rows read back from disk; the file is ours, this only catches drift. */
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

const foldersSchema = z.record(
  z.string(),
  z.object({
    uidValidity: z.string(),
    messages: z.array(z.custom<MessageSummary>(looksLikeSummary)),
    // A feed position that does not read back is dropped alone: the rows are still good, and
    // the folder simply starts a new feed.
    delta: z.object({ link: z.string(), since: z.string().nullable(), syncedAt: z.number() }).optional().catch(undefined),
  }),
);

const payloadSchema = z.object({ accounts: z.record(z.string(), foldersSchema) });
const fileSchema = z.object({ version: z.number().int().positive(), data: z.string() });

type Payload = z.infer<typeof payloadSchema>;

/**
 * Moves the lists of `mail-cache.json` into the row store and removes the file. The file stays when the
 * rows could not be written to disk, or when a newer app wrote it. A file that cannot be read is
 * reported and removed: its rows are copies of the server's, which are downloaded again.
 */
export function importMailCache(filePath: string, cipher: Cipher, rows: RowStore): void {
  if (!existsSync(filePath)) return;
  // Without the keychain nothing can be read or kept: leave the file for a later start.
  if (!cipher.isEncryptionAvailable() || !rows.persistent) return;
  let payload: Payload;
  try {
    const file = fileSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
    if (file.version > VERSION) throw new NewerFileError(file.version, VERSION);
    const stored: unknown = JSON.parse(cipher.decryptString(Buffer.from(file.data, "base64")));
    payload = payloadSchema.parse(migrate(stored, file.version, VERSION, MIGRATIONS));
  } catch (error) {
    if (error instanceof NewerFileError) {
      reportError("storage", "The mail cache was written by a newer MiniMail; it is not used and not changed", error);
      return;
    }
    reportError("storage", "Could not read the saved mail list; it will be downloaded again", error);
    rmSync(filePath, { force: true });
    return;
  }
  for (const [accountId, folders] of Object.entries(payload.accounts)) {
    for (const [folder, copy] of Object.entries(folders)) {
      rows.save(accountId, folder as MailFolder, { uidValidity: copy.uidValidity, messages: copy.messages, delta: copy.delta });
      // Not written (the disk is full, say; it was reported): keep the file and try again next start.
      if (rows.index(accountId, folder as MailFolder).length < new Set(copy.messages.map((message) => message.id)).size) return;
    }
  }
  rmSync(filePath, { force: true });
}
