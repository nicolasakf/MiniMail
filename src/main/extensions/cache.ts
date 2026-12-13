interface CacheEntry<T> {
  key: string;
  version: number;
  value: T;
}

/**
 * Per-tab projection cache invalidated monotonically on global mail/AI/attachment updates
 * or targeted per-tab lifecycle changes (install, disable, remove).
 */
export class TabProjectionCache<T> {
  private _version = 0;
  private readonly entries = new Map<string, CacheEntry<T>>();

  /** Monotonic global data version incremented on every global `invalidate()`. */
  get version(): number {
    return this._version;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Builds a cache key combining a tab's revision, grants digest, and the current data version. */
  key(revision: string, grantsDigest: string): string {
    return `${revision}\0${grantsDigest}\0${this._version}`;
  }

  get(tab: string, key: string): T | undefined {
    const entry = this.entries.get(tab);
    if (!entry || entry.version !== this._version || entry.key !== key) return undefined;
    return entry.value;
  }

  set(tab: string, key: string, value: T, expectedVersion?: number): void {
    if (expectedVersion !== undefined && expectedVersion !== this._version) return;
    this.entries.set(tab, { key, version: this._version, value });
  }

  /**
   * Without `tab`, bumps the global version and clears all cached projections (on row, body,
   * attachment, or AI updates). With `tab`, evicts only that tab's entry.
   */
  invalidate(tab?: string): void {
    if (tab !== undefined) {
      this.entries.delete(tab);
      return;
    }
    this._version += 1;
    this.entries.clear();
  }
}
