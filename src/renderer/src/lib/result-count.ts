/** How many conversations a search found, as the list header says it. */
export interface ResultCount {
  count: number;
  /** The search stopped before the end: more matched than it holds. */
  capped: boolean;
}

/** "12 results", "1 result" or "No results", and "(capped)" after it when more matched than the search holds. */
export function resultCountText({ count, capped }: ResultCount): string {
  const text = count === 0 ? "No results" : `${count.toLocaleString("en-US")} ${count === 1 ? "result" : "results"}`;
  return capped ? `${text} (capped)` : text;
}
