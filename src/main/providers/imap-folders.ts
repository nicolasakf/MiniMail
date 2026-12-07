/**
 * Which IMAP mailboxes feed each of MiniMail's folders, and how a message of one is named.
 *
 * Each folder has one mailbox of its own (the Inbox, the one marked as Archive, and so on). Every other
 * mailbox of the server that can hold mail is an extra one, shown inside the Inbox, except a second Sent,
 * Drafts, Trash, Spam or Archive mailbox, which is shown with the first. Nothing is moved on the server.
 */
import { createHash } from "node:crypto";

import specialUseNames from "imapflow/lib/special-use.js";

import type { MailFolder } from "@shared/types";

export type MailboxFolder = Exclude<MailFolder, "pinned">;

export interface ExtraMailbox {
  /** The folder of MiniMail its mail is shown in. */
  folder: MailboxFolder;
  path: string;
  /** Names the mailbox inside message ids without spelling its name in the plain columns of the database. */
  key: string;
}

/** What a LIST answer says of one mailbox. */
export interface ListedMailbox {
  path: string;
  delimiter?: string;
  flags?: ReadonlySet<string>;
}

const DESTINATION_OF: Readonly<Record<string, MailboxFolder>> = {
  "\\Sent": "sent",
  "\\Drafts": "drafts",
  "\\Trash": "trash",
  "\\Junk": "spam",
  "\\Archive": "archive",
};
/** Mailboxes that only show mail kept elsewhere, and ones that cannot be opened. */
const LEFT_OUT = ["\\All", "\\Flagged", "\\Important", "\\Noselect", "\\NonExistent"];

export const mailboxKey = (path: string): string => createHash("sha256").update(path).digest("hex").slice(0, 16);

/**
 * A UID only means something in its own mailbox and numbering, so the id of a message of an extra mailbox
 * names all three. A message of the folder's own mailbox keeps the plain UID (its numbering is the folder's).
 */
export const extraNativeId = (key: string, uidValidity: string, uid: number): string => `${key}.${uidValidity}.${uid}`;

export interface NativeRef {
  /** "" for the folder's own mailbox. */
  key: string;
  /** Extra mailboxes only. */
  uidValidity?: string;
  uid: number;
}

export function parseNativeId(nativeId: string): NativeRef | null {
  if (/^\d+$/.test(nativeId)) return { key: "", uid: Number(nativeId) };
  const found = /^([0-9a-f]{16})\.(\d+)\.(\d+)$/.exec(nativeId);
  return found ? { key: found[1]!, uidValidity: found[2]!, uid: Number(found[3]) } : null;
}

function destinationOf(mailbox: ListedMailbox): MailboxFolder {
  const flagged = Object.keys(DESTINATION_OF).find((flag) => mailbox.flags?.has(flag));
  if (flagged) return DESTINATION_OF[flagged]!;
  // A second "Spam" or "Deleted Messages" is not marked by the server: its name says what it is. Only
  // at the top level (or right under the Inbox): "Projects/Sent" is a folder of the person's.
  const parts = mailbox.delimiter ? mailbox.path.split(mailbox.delimiter) : [mailbox.path];
  if (parts.length > 2 || (parts.length === 2 && parts[0]!.toUpperCase() !== "INBOX")) return "inbox";
  const named = specialUseNames.specialUse(false, { flags: new Set(), name: parts[parts.length - 1]! })?.flag;
  return (named ? DESTINATION_OF[named] : undefined) ?? "inbox";
}

/** Every mailbox that holds mail and is not already a folder's own (`own`). */
export function extraMailboxes(mailboxes: readonly ListedMailbox[], own: ReadonlySet<string>): ExtraMailbox[] {
  return mailboxes.flatMap((mailbox) => {
    if (own.has(mailbox.path) || mailbox.path.toUpperCase() === "INBOX" || LEFT_OUT.some((flag) => mailbox.flags?.has(flag))) return [];
    return [{ folder: destinationOf(mailbox), path: mailbox.path, key: mailboxKey(mailbox.path) }];
  });
}
