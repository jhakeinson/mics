import { describe, expect, it, vi } from "vitest";

import {
  createFeatureFlagRowCache,
  FEATURE_FLAG_CACHE_MAX_ENTRIES,
  type FeatureFlagCacheReport,
  type FeatureFlagRows,
} from "@/modules/feature-flags/cache";
import type { FeatureFlagRecord } from "@/modules/feature-flags/repository";

/**
 * §34's TTL map, on its own: the clock, the lifetime and the loader are all
 * arguments, so both bounds §35 asks for are pure logic and are tested as such
 * (CODING_STANDARDS 8.1).
 *
 * The layers above it — the per-request memo, the log lines, and what an
 * unreachable store does to an evaluation — are
 * `tests/unit/feature-flag-observability.test.ts`, over the real accessor, the
 * real provider and the real SDK.
 */

function row(key: string, municipalityId: string | null = null): FeatureFlagRecord {
  return {
    key,
    municipalityId,
    environment: "test",
    enabled: false,
    config: null,
    updatedAt: new Date("2026-09-07T20:00:00.000Z"),
  };
}

/** A loader that answers a distinguishable row set and counts its calls. */
function loaderFor(key: string) {
  const load = vi.fn(
    (): Promise<FeatureFlagRows> => Promise.resolve([row(key)] as FeatureFlagRows),
  );

  return load;
}

/** A cache over a clock a test advances by hand. */
function cacheWith(options: { ttlMs?: number; maxEntries?: number } = {}) {
  const clock = { now: 1_000 };
  const reports: FeatureFlagCacheReport[] = [];
  const cache = createFeatureFlagRowCache({
    ttlMs: () => options.ttlMs ?? 30_000,
    maxEntries: options.maxEntries,
    now: () => clock.now,
    onRead: (report) => reports.push(report),
  });

  return { cache, clock, reports, advance: (ms: number) => (clock.now += ms) };
}

describe("the TTL bound (§34, §35)", () => {
  it("answers a second read from the map without loading", async () => {
    const { cache } = cacheWith();
    const load = loaderFor("household_registry");

    await cache.read("m1:test", load);
    await cache.read("m1:test", load);

    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1, entries: 1 });
  });

  it("expires an entry at its TTL, not after it", async () => {
    const { cache, advance } = cacheWith({ ttlMs: 30_000 });
    const load = loaderFor("household_registry");

    await cache.read("m1:test", load);

    advance(29_999);
    await cache.read("m1:test", load);
    expect(load).toHaveBeenCalledTimes(1);

    // The lifetime is `FEATURE_FLAG_CACHE_TTL_MS` exactly: at the boundary the
    // entry is already gone, so the staleness window ADR-0010 accepts is the
    // configured number and not a millisecond more.
    advance(1);
    await cache.read("m1:test", load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 2, expirations: 1, entries: 1 });
  });

  it("does not cache across reads at all when the TTL is zero", async () => {
    const { cache } = cacheWith({ ttlMs: 0 });
    const load = loaderFor("household_registry");

    await cache.read("m1:test", load);
    await cache.read("m1:test", load);

    // What `.env.test` configures, so an integration test reads the row it
    // just wrote. The request memo is a separate layer and still applies.
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.stats()).toMatchObject({ hits: 0, misses: 2, entries: 0 });
  });

  it("keys by municipality and environment, so one tenant cannot answer for another", async () => {
    const { cache } = cacheWith();
    const sanRoque = vi.fn(
      (): Promise<FeatureFlagRows> => Promise.resolve([row("a", "m1")] as FeatureFlagRows),
    );
    const exampleCity = vi.fn(
      (): Promise<FeatureFlagRows> => Promise.resolve([row("a", "m2")] as FeatureFlagRows),
    );

    expect(await cache.read("m1:test", sanRoque)).toEqual([row("a", "m1")]);
    expect(await cache.read("m2:test", exampleCity)).toEqual([row("a", "m2")]);
    expect(await cache.read("m1:production", sanRoque)).toEqual([row("a", "m1")]);

    expect(cache.stats()).toMatchObject({ hits: 0, misses: 3, entries: 3 });
  });
});

describe("the entry bound (§35: no unbounded growth)", () => {
  it("bounds an unconfigured cache at the number ADR-0010 documents", async () => {
    const { cache } = cacheWith();

    // Pinned rather than derived: the number is in the ADR and in an
    // operator's head, and changing it is a decision (CODING_STANDARDS 8.5).
    expect(FEATURE_FLAG_CACHE_MAX_ENTRIES).toBe(256);

    for (let tenant = 0; tenant <= FEATURE_FLAG_CACHE_MAX_ENTRIES; tenant += 1) {
      await cache.read(`m${tenant}:test`, loaderFor("household_registry"));
    }

    expect(cache.stats()).toMatchObject({
      entries: FEATURE_FLAG_CACHE_MAX_ENTRIES,
      evictions: 1,
    });
  });

  it("evicts rather than growing past its bound", async () => {
    const { cache } = cacheWith({ maxEntries: 3 });

    for (const tenant of ["m1", "m2", "m3", "m4", "m5"]) {
      await cache.read(`${tenant}:test`, loaderFor("household_registry"));
    }

    // Five tenants, three entries: the map is bounded in entry count however
    // many tenants an instance happens to serve.
    expect(cache.stats()).toMatchObject({ entries: 3, evictions: 2 });
  });

  it("evicts the oldest insertion, which is the entry closest to expiring", async () => {
    const { cache } = cacheWith({ maxEntries: 2 });
    const first = loaderFor("first");
    const second = loaderFor("second");
    const third = loaderFor("third");

    await cache.read("m1:test", first);
    await cache.read("m2:test", second);
    // Admits `m3` and evicts `m1`, predictably: every entry has the same
    // lifetime, so the first one in is the one with the least left.
    await cache.read("m3:test", third);

    await cache.read("m2:test", second);
    expect(second).toHaveBeenCalledTimes(1);

    await cache.read("m1:test", first);
    expect(first).toHaveBeenCalledTimes(2);
    expect(cache.stats()).toMatchObject({ entries: 2, evictions: 2, hits: 1, misses: 4 });
  });

  it("re-admits a reloaded key at the back of the queue", async () => {
    const { cache, advance } = cacheWith({ ttlMs: 10_000, maxEntries: 2 });
    const first = loaderFor("first");
    const second = loaderFor("second");
    const third = loaderFor("third");

    await cache.read("m1:test", first);
    await cache.read("m2:test", second);

    advance(10_000);
    // `m1` expires and reloads, so it is now the *newest* entry and `m2` is
    // the oldest — the eviction order follows the loads, not the first sight
    // of a key.
    await cache.read("m1:test", first);
    await cache.read("m3:test", third);

    await cache.read("m1:test", first);
    expect(first).toHaveBeenCalledTimes(2);
    expect(cache.stats()).toMatchObject({ entries: 2, evictions: 1 });
  });
});

describe("a load that fails (§35)", () => {
  it("does not keep the failure for a TTL", async () => {
    const { cache } = cacheWith();
    const down = vi.fn(
      (): Promise<FeatureFlagRows> => Promise.reject(new Error("ECONNREFUSED")),
    );
    const back = loaderFor("household_registry");

    await expect(cache.read("m1:test", down)).rejects.toThrow("ECONNREFUSED");

    // The store recovering must not have to wait out a cached outage: the next
    // read retries rather than being answered from the rejection (ADR-0010).
    expect(await cache.read("m1:test", back)).toEqual([row("household_registry")]);
    expect(back).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ misses: 2, hits: 0, entries: 1 });
  });

  it("hands the rejection to every caller that shared the load", async () => {
    const { cache } = cacheWith();
    const down = vi.fn(
      (): Promise<FeatureFlagRows> => Promise.reject(new Error("ECONNREFUSED")),
    );

    const both = [cache.read("m1:test", down), cache.read("m1:test", down)];

    await expect(Promise.allSettled(both)).resolves.toEqual([
      { status: "rejected", reason: new Error("ECONNREFUSED") },
      { status: "rejected", reason: new Error("ECONNREFUSED") },
    ]);
    // One load between them: a cold instance sends one query at a store it
    // cannot reach, not one per concurrent request.
    expect(down).toHaveBeenCalledTimes(1);
  });
});

describe("what it reports (§35's observability)", () => {
  it("reports the outcome, the lifetime in force and the counters of each read", async () => {
    const { cache, reports, advance } = cacheWith({ ttlMs: 5_000 });
    const load = loaderFor("household_registry");

    await cache.read("m1:test", load);
    await cache.read("m1:test", load);
    advance(5_000);
    await cache.read("m1:test", load);

    expect(reports.map((report) => report.outcome)).toEqual(["MISS", "HIT", "MISS"]);
    expect(reports.every((report) => report.ttlMs === 5_000)).toBe(true);
    expect(reports.at(-1)?.stats).toEqual({
      entries: 1,
      hits: 1,
      misses: 2,
      expirations: 1,
      evictions: 0,
    });
  });

  it("coalesces concurrent misses into one load", async () => {
    const { cache } = cacheWith();
    let resolve: (rows: FeatureFlagRows) => void = () => {};
    const load = vi.fn(
      (): Promise<FeatureFlagRows> =>
        new Promise((settle) => {
          resolve = settle;
        }),
    );

    const both = Promise.all([cache.read("m1:test", load), cache.read("m1:test", load)]);

    resolve([row("household_registry")]);

    expect(await both).toEqual([[row("household_registry")], [row("household_registry")]]);
    // The promise is what is cached, so requests that miss together share one
    // query rather than each opening their own.
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1 });
  });

  it("starts over when it is cleared", async () => {
    const { cache } = cacheWith();
    const load = loaderFor("household_registry");

    await cache.read("m1:test", load);
    cache.clear();
    await cache.read("m1:test", load);

    expect(load).toHaveBeenCalledTimes(2);
    // Back to how it started, counters and all: a test's next assertion is
    // about its own reads and not about the ones before it.
    expect(cache.stats()).toEqual({
      entries: 1,
      hits: 0,
      misses: 1,
      expirations: 0,
      evictions: 0,
    });
  });
});

describe("what an administrator's write does to it (§36, ADR-0010)", () => {
  it("reloads on the next read, inside the TTL that had not expired", async () => {
    const { cache, reports } = cacheWith({ ttlMs: 30_000 });
    const load = loaderFor("household_registry");

    await cache.read("m1:test", load);
    // Still well inside the window: without the invalidation this read would
    // be a hit, and the administrator who just switched the flag off would be
    // told it is still on for the rest of the TTL.
    cache.invalidate();
    await cache.read("m1:test", load);

    expect(load).toHaveBeenCalledTimes(2);
    expect(reports.map((report) => report.outcome)).toEqual(["MISS", "MISS"]);
  });

  it("drops every tenant's entry, because a global default is every tenant's", async () => {
    const { cache } = cacheWith({ ttlMs: 30_000 });
    const load = loaderFor("household_registry");

    await cache.read("m1:test", load);
    await cache.read("m2:test", load);
    cache.invalidate();

    expect(cache.stats().entries).toBe(0);
  });

  it("keeps the counters, which are the process's and not one write's", async () => {
    const { cache } = cacheWith({ ttlMs: 30_000 });
    const load = loaderFor("household_registry");

    await cache.read("m1:test", load);
    await cache.read("m1:test", load);
    cache.invalidate();

    // A write is not a restart: an operator watching the hit rate (§35) must
    // not see it reset every time a flag is toggled.
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1, entries: 0 });
  });
});
