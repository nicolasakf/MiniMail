import { describe, expect, it } from "vitest";
import { TabProjectionCache } from "./cache";

describe("TabProjectionCache", () => {
  it("stores and retrieves entries keyed by revision, grants digest, and global version", () => {
    const cache = new TabProjectionCache<{ count: number }>();
    expect(cache.version).toBe(0);
    expect(cache.size).toBe(0);

    const k1 = cache.key("rev-1", "grants-1");
    cache.set("tab-a", k1, { count: 42 });
    expect(cache.size).toBe(1);
    expect(cache.get("tab-a", k1)).toEqual({ count: 42 });

    // Changing revision or grants digest misses
    expect(cache.get("tab-a", cache.key("rev-2", "grants-1"))).toBeUndefined();
    expect(cache.get("tab-a", cache.key("rev-1", "grants-2"))).toBeUndefined();

    // Overwriting the same tab keeps bounded 1 entry per tab
    const k2 = cache.key("rev-2", "grants-1");
    cache.set("tab-a", k2, { count: 99 });
    expect(cache.size).toBe(1);
    expect(cache.get("tab-a", k1)).toBeUndefined();
    expect(cache.get("tab-a", k2)).toEqual({ count: 99 });
  });

  it("evicts a single tab without bumping global version or disturbing other tabs", () => {
    const cache = new TabProjectionCache<string>();
    const ka = cache.key("r1", "g1");
    const kb = cache.key("r2", "g2");
    cache.set("tab-a", ka, "projection-a");
    cache.set("tab-b", kb, "projection-b");

    cache.invalidate("tab-a");
    expect(cache.version).toBe(0);
    expect(cache.size).toBe(1);
    expect(cache.get("tab-a", ka)).toBeUndefined();
    expect(cache.get("tab-b", kb)).toBe("projection-b");
  });

  it("bumps version monotonically and clears all entries on global invalidate()", () => {
    const cache = new TabProjectionCache<string>();
    const ka = cache.key("r1", "g1");
    cache.set("tab-a", ka, "v0-a");
    cache.set("tab-b", "custom-key", "v0-b");

    cache.invalidate();
    expect(cache.version).toBe(1);
    expect(cache.size).toBe(0);
    expect(cache.get("tab-a", ka)).toBeUndefined();
    expect(cache.get("tab-b", "custom-key")).toBeUndefined();

    const kaNext = cache.key("r1", "g1");
    expect(kaNext).not.toBe(ka);
    cache.set("tab-a", kaNext, "v1-a");
    expect(cache.get("tab-a", kaNext)).toBe("v1-a");

    cache.invalidate();
    expect(cache.version).toBe(2);
    expect(cache.get("tab-a", kaNext)).toBeUndefined();
  });

  it("ignores stale async writes when expectedVersion no longer matches", () => {
    const cache = new TabProjectionCache<string>();
    const startedVersion = cache.version;
    const key = cache.key("r1", "g1");

    // Global invalidation happens while async projection is in flight
    cache.invalidate();
    cache.set("tab-a", key, "stale-value", startedVersion);

    expect(cache.size).toBe(0);
    expect(cache.get("tab-a", key)).toBeUndefined();
  });
});
