import { dropFolderDuplicates } from "@shared/dashboard";
import { isEmptySearch, parseSearch, searchPredicate, type SearchLookups } from "@shared/search-query";
import type { MessageSummary, ShownFolder } from "@shared/types";

/** Conversations matching a search, by folder, for the folders the list is not showing. */
export type HiddenFolderMatches = Partial<Record<ShownFolder, number>>;

/**
 * How many conversations of each folder that is switched off match the search. Only folders with
 * at least one match appear in the answer. `rows` is what each folder holds, in the order the list
 * shows them: a message the Inbox also holds (Gmail's All Mail) counts for the Inbox only, as in the list.
 */
export function hiddenFolderMatches(
  rows: readonly MessageSummary[],
  shown: readonly ShownFolder[],
  query: string,
  lookups: SearchLookups,
  unreadOnly: boolean,
): HiddenFolderMatches {
  const search = parseSearch(query);
  if (isEmptySearch(search)) return {};
  const matches = searchPredicate(search, lookups);
  const byFolder = new Map<ShownFolder, Set<string>>();
  for (const message of dropFolderDuplicates(rows)) {
    const folder = message.folder as ShownFolder;
    if (message.sorting || shown.includes(folder) || !matches(message)) continue;
    let threads = byFolder.get(folder);
    if (!threads) byFolder.set(folder, (threads = new Set()));
    // Only a matching unread message makes its conversation unread in the filtered list.
    if (!unreadOnly || message.unread) threads.add(`${message.accountId}:${message.threadId}`);
  }
  const found: HiddenFolderMatches = {};
  for (const [folder, threads] of byFolder) {
    if (threads.size > 0) found[folder] = threads.size;
  }
  return found;
}
