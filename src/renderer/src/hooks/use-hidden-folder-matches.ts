import { useMemo } from "react";

import { parseSearch, type SearchLookups } from "@shared/search-query";
import type { MessageSummary, ShownFolder } from "@shared/types";

import { hiddenFolderMatches, type HiddenFolderMatches } from "@/lib/hidden-folder-matches";

const NONE: HiddenFolderMatches = {};

/**
 * How many conversations match the search in each folder the list is not showing, so the folder
 * buttons can say where more results are. Counts what the search of the stored mail found.
 */
export function useHiddenFolderMatches({
  enabled,
  query,
  rows,
  shown,
  lookups,
  unreadOnly,
}: {
  /** Whether the list can show these folders at all (the Inbox list). */
  enabled: boolean;
  query: string;
  /** What the search found, in every folder it covered. */
  rows: readonly MessageSummary[];
  shown: readonly ShownFolder[];
  lookups: SearchLookups;
  unreadOnly: boolean;
}): HiddenFolderMatches {
  const shownKey = shown.join(",");
  return useMemo(() => {
    if (!enabled || rows.length === 0) return NONE;
    // The words were already matched, some in saved text only the search has read.
    const words = parseSearch(query).words.join(" ");
    return hiddenFolderMatches(rows, shownKey === "" ? [] : (shownKey.split(",") as ShownFolder[]), query, { ...lookups, textOf: () => words }, unreadOnly);
  }, [enabled, query, rows, shownKey, lookups, unreadOnly]);
}
