import {
  Archive,
  Flame,
  Inbox,
  Mail,
  MailOpen,
  Pin,
  PinOff,
  ShieldAlert,
  Trash2,
  type LucideIcon,
} from "lucide-react";

import { shortcutHint, type ShortcutId, type Shortcuts } from "@shared/shortcuts";
import { MOVE_FOLDERS, type Thread } from "@shared/threads";
import type { MailAction, MailFolder } from "@shared/types";

import { isLocalDraftThread } from "./local-drafts";

export interface RowAction {
  action: MailAction;
  label: string;
  icon: LucideIcon;
  /** Keyboard shortcut hint shown in tooltips. */
  hint?: string;
}

/** A folder a conversation can be moved to. */
type MoveTarget = (typeof MOVE_FOLDERS)[number];

/**
 * The folders a conversation can be moved to from where it is. The set is the same everywhere:
 * every folder but the one it is already in. Pinned is a view of the Inbox, so it counts as the
 * Inbox. A conversation outside the four folders (Sent, Drafts) can still be archived or trashed.
 */
function moveTargets(folder: MailFolder): MoveTarget[] {
  const current = folder === "pinned" ? "inbox" : folder;
  const inFolder = (MOVE_FOLDERS as readonly MailFolder[]).includes(current);
  return (["inbox", "archive", "trash", "spam"] as const).filter((target) =>
    inFolder ? target !== current : target === "archive" || target === "trash",
  );
}

/** The shortcut of each move; it works in every folder. */
const MOVE_SHORTCUTS: Record<MoveTarget, ShortcutId> = {
  inbox: "moveToInbox",
  archive: "archive",
  trash: "trash",
  spam: "spam",
};

/** The moves offered from `folder`, with the shortcut each one answers to now. */
const moveActions = (folder: MailFolder, shortcuts: Shortcuts): RowAction[] =>
  moveTargets(folder).map((target) => ({ ...MOVE_TARGETS[target], hint: shortcutHint(shortcuts[MOVE_SHORTCUTS[target]]) }));

/**
 * The quick actions for a conversation, in the toolbar of an open conversation and in its menu.
 * They are the same whatever folder it is in (where it sits is just where it happens to be): Pin,
 * read / unread, then a move to each of the other folders. A move to the folder it is already in
 * is the only thing left out. In Trash and Spam, where mail is discarded for good, "Delete
 * forever" comes last. This order (Pin, read, Inbox, Archive, Trash, Spam, Delete forever) holds
 * everywhere actions are listed.
 */
export function actionsForThread(folder: MailFolder, thread: Thread, shortcuts: Shortcuts): RowAction[] {
  if (folder === "drafts" || isLocalDraftThread(thread)) return draftActions(thread, shortcuts);
  const moves = moveActions(folder, shortcuts);
  const read = shortcutHint(shortcuts.toggleRead);
  const toggles: RowAction[] = [
    pinAction(thread, shortcuts),
    thread.unread
      ? { action: "markRead", label: "Mark as read", icon: MailOpen, hint: read }
      : { action: "markUnread", label: "Mark as unread", icon: Mail, hint: read },
  ];
  // Pin, read / unread, then the moves in the order Inbox, Archive, Trash, Spam (`moves` already is).
  const actions: RowAction[] = [...toggles, ...moves];
  if (folder === "trash" || folder === "spam") {
    actions.push({ action: "deleteForever", label: "Delete forever", icon: Flame });
  }
  return actions;
}

/**
 * A draft is unfinished mail, not something to file: archiving only hides it and it is never
 * unread. What is left is to pin it, to keep it at the top of Drafts (a pin is kept on this
 * computer only, so it works the same for a draft on the server and one written here), and to
 * delete it.
 */
const draftActions = (thread: Pick<Thread, "pinned">, shortcuts: Shortcuts): RowAction[] => [
  pinAction(thread, shortcuts),
  { ...DELETE_DRAFT, hint: shortcutHint(shortcuts.trash) },
];

const pinAction = (thread: Pick<Thread, "pinned">, shortcuts: Shortcuts): RowAction => {
  const hint = shortcutHint(shortcuts.pin);
  return thread.pinned ? { action: "unpin", label: "Unpin", icon: PinOff, hint } : { action: "pin", label: "Pin", icon: Pin, hint };
};

/** Delete: a draft written here is removed from this computer, one on the server goes to its Trash. */
export const DELETE_DRAFT: RowAction = { action: "trash", label: "Delete draft", icon: Trash2 };

const MOVE_TARGETS: Record<(typeof MOVE_FOLDERS)[number], Omit<RowAction, "hint">> = {
  inbox: { action: "unarchive", label: "Move to Inbox", icon: Inbox },
  archive: { action: "archive", label: "Archive", icon: Archive },
  trash: { action: "trash", label: "Move to Trash", icon: Trash2 },
  spam: { action: "spam", label: "Report spam", icon: ShieldAlert },
};

/**
 * The buttons shown on a row under the pointer, whatever folder it is in: Pin, then a move to
 * each of the other folders (Inbox, Archive, Trash, Spam).
 */
export function rowHoverActions(folder: MailFolder, thread: Pick<Thread, "pinned" | "latest">, shortcuts: Shortcuts): RowAction[] {
  if (folder === "drafts" || isLocalDraftThread(thread)) return draftActions(thread, shortcuts);
  return [pinAction(thread, shortcuts), ...moveActions(folder, shortcuts)];
}
