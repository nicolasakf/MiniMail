/**
 * The stored mail a view holds beside its lists is read once and then kept up to date with what changes.
 * Each function answers with the array it was given when it changes nothing, so nothing is redrawn.
 */
import type { MailFolder, MessageSummary } from "@shared/types";

import { sameRow } from "@/lib/merge";

/**
 * The ids a list held before and no longer does: moved, deleted, or pushed past the lists' window by
 * newer mail. An empty list is a view being switched, not mail leaving it.
 */
export function leftTheList(before: ReadonlySet<string> | null, now: ReadonlySet<string>): string[] {
  if (!before || now.size === 0) return [];
  return [...before].filter((id) => !now.has(id));
}

/** The rows held without those a list holds now: the list brings them. */
export function withoutListed(rows: MessageSummary[], listed: ReadonlySet<string>): MessageSummary[] {
  return rows.some((row) => listed.has(row.id)) ? rows.filter((row) => !listed.has(row.id)) : rows;
}

/** The rows held plus those found stored that no list holds. */
export function withAdded(
  rows: MessageSummary[],
  found: readonly MessageSummary[],
  folders: readonly MailFolder[],
  listed: ReadonlySet<string>,
): MessageSummary[] {
  const held = new Set(rows.map((row) => row.id));
  const added = found.filter((row) => row.unlisted && folders.includes(row.folder) && !held.has(row.id) && !listed.has(row.id));
  return added.length > 0 ? [...rows, ...added] : rows;
}

/**
 * The rows held after a command on a message no list holds: `after` is the message now, null when it is
 * gone. One moved out of the view's folders stays held (a view leaves it out), so an undo finds it.
 */
export function withApplied(
  rows: MessageSummary[],
  before: MessageSummary,
  after: MessageSummary | null,
  folders: readonly MailFolder[],
): MessageSummary[] {
  const next: MessageSummary | null = after ? { ...after, unlisted: true } : null;
  const matches = (row: MessageSummary) => row.id === before.id || row.id === next?.id;
  const found = rows.filter(matches);
  if (found.length === 0) return next && folders.includes(next.folder) ? [...rows, next] : rows;
  if (next && found.length === 1 && sameRow(found[0]!, next)) return rows;
  const others = rows.filter((row) => !matches(row));
  return next ? [...others, next] : others;
}

/** `rows.map`, answering with `rows` itself when no row changed. */
export function mapRows(rows: MessageSummary[], change: (row: MessageSummary) => MessageSummary): MessageSummary[] {
  const next = rows.map(change);
  return next.every((row, index) => row === rows[index]) ? rows : next;
}
