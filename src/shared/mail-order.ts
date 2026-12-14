/** Stable newest-first order. Parse each timestamp once, even when several folders are interleaved. */
export function newestFirst<T>(items: readonly T[], dateOf: (item: T) => string): T[] {
  return items
    .map((item) => ({ item, time: Date.parse(dateOf(item)) }))
    .sort((a, b) => b.time - a.time)
    .map(({ item }) => item);
}
