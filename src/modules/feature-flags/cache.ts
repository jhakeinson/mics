import type { FeatureFlagRecord } from "./repository";

/**
 * The second of §34's two cache layers: a bounded, time-limited map of one
 * tenant's applicable rows, shared by every request the process serves.
 *
 * The first layer is the per-request memo in `./evaluation-scope.ts`. It is
 * what makes a repeated evaluation inside one request free; this one is what
 * makes the *first* evaluation of most requests free, which is the query per
 * evaluation §34 exists to remove.
 *
 * Two bounds, not one, because §35 asks for both and because Vercel's
 * execution model is many short-lived instances rather than one long-lived
 * process. The TTL bounds staleness; the entry count bounds memory, so an
 * instance that happens to serve a hundred municipalities cannot grow a map
 * per tenant and keep it.
 *
 * Nothing here reads a database or a request: the clock, the lifetime and the
 * loader are all arguments, so the expiry and the eviction are unit-testable
 * as the pure logic they are (CODING_STANDARDS 8.1). The one instance the
 * application uses is created in `./source.ts`, where the loader is the
 * repository.
 */

/** The rows one key holds: the tenant's applicable layers (§29). */
export type FeatureFlagRows = readonly FeatureFlagRecord[];

/** Whether a read was answered from the map or had to load. */
export type FeatureFlagCacheOutcome = "HIT" | "MISS";

/**
 * The process's counters, since it started. §35 asks for observability of hits
 * and misses; the expirations and evictions are here because they are the two
 * ways an entry leaves, and a hit rate that collapsed tells an operator very
 * little without them — a TTL too short and a bound too small look the same
 * from the outside.
 */
export type FeatureFlagCacheStats = {
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly expirations: number;
  readonly evictions: number;
};

/** What one read cost, reported to whoever is watching (§35, §86). */
export type FeatureFlagCacheReport = {
  readonly outcome: FeatureFlagCacheOutcome;
  /** The lifetime in force for this read, which is configuration (§34). */
  readonly ttlMs: number;
  readonly stats: FeatureFlagCacheStats;
};

export type FeatureFlagRowCache = {
  read(key: string, load: () => Promise<FeatureFlagRows>): Promise<FeatureFlagRows>;
  stats(): FeatureFlagCacheStats;
  /**
   * Drops every entry and every counter, so the cache is as it was at
   * startup. For a test, whose next assertion is about its own reads.
   */
  clear(): void;
};

export type FeatureFlagRowCacheOptions = {
  /**
   * Read per call rather than captured, because the lifetime comes from
   * `FEATURE_FLAG_CACHE_TTL_MS` through `serverEnv()` and a cache constructed
   * at module load would otherwise pin whatever the environment said before
   * the first request. Zero disables the layer — see `read`.
   */
  ttlMs: () => number;
  maxEntries?: number;
  now?: () => number;
  onRead?: (report: FeatureFlagCacheReport) => void;
};

/**
 * The entry bound.
 *
 * One entry is one municipality in one environment, holding the registry's few
 * keys times §29's two layers — kilobytes, not megabytes — so the bound is
 * about refusing unbounded growth (§35) rather than about a budget. It is a
 * constant and not configuration because there is no deployment-specific
 * knowledge that would set it: an instance serving more distinct tenants than
 * this in one TTL is thrashing, and the eviction counter is what says so.
 */
export const FEATURE_FLAG_CACHE_MAX_ENTRIES = 256;

export function createFeatureFlagRowCache({
  ttlMs,
  maxEntries = FEATURE_FLAG_CACHE_MAX_ENTRIES,
  now = Date.now,
  onRead,
}: FeatureFlagRowCacheOptions): FeatureFlagRowCache {
  type Entry = { readonly rows: Promise<FeatureFlagRows>; readonly expiresAt: number };

  const entries = new Map<string, Entry>();
  let hits = 0;
  let misses = 0;
  let expirations = 0;
  let evictions = 0;

  const stats = (): FeatureFlagCacheStats => ({
    entries: entries.size,
    hits,
    misses,
    expirations,
    evictions,
  });

  /**
   * Evicts from the front of the map, which is insertion order.
   *
   * Predictable, as §35 requires, and predictably the *right* entry: every
   * entry gets the same lifetime, so the oldest insertion is also the one
   * closest to expiring. Evicting it costs the process the least remaining
   * cache it has.
   */
  function evictOverflow(): void {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();

      if (oldest.done === true) {
        return;
      }

      entries.delete(oldest.value);
      evictions += 1;
    }
  }

  return {
    /**
     * The tenant's rows, from the map when they are still fresh and from
     * `load` when they are not.
     *
     * The *promise* is what is stored, not the resolved rows, so requests that
     * miss together share one load rather than each opening their own — the
     * stampede a cold instance would otherwise send at the database.
     *
     * A rejected load is not kept. The per-request memo deliberately holds on
     * to its rejection, because two reads of one request must not disagree;
     * this layer must not hold on to one, because that would keep answering
     * from an outage for a whole TTL after the store came back. So the entry
     * is removed when the load fails, and the next request retries — and it is
     * the caller's throw, not a cached one, that degrades to the safe default
     * (§35).
     */
    read(key, load) {
      const lifetime = ttlMs();
      const cached = entries.get(key);

      if (cached !== undefined) {
        if (cached.expiresAt > now()) {
          hits += 1;
          onRead?.({ outcome: "HIT", ttlMs: lifetime, stats: stats() });

          return cached.rows;
        }

        entries.delete(key);
        expirations += 1;
      }

      misses += 1;

      const rows = load();

      // Zero is a deployment saying "do not cache across requests" — what
      // `.env.test` sets, so a test reads the rows it just wrote. The
      // per-request memo still applies, so even then one request costs one
      // query.
      if (lifetime > 0) {
        const entry: Entry = { rows, expiresAt: now() + lifetime };

        entries.set(key, entry);
        // `void`: this handler exists to evict, and the rejection itself is
        // delivered to the caller through `rows`, which is what awaits it.
        void rows.catch(() => {
          if (entries.get(key) === entry) {
            entries.delete(key);
          }
        });
        evictOverflow();
      }

      onRead?.({ outcome: "MISS", ttlMs: lifetime, stats: stats() });

      return rows;
    },

    stats,

    clear(): void {
      entries.clear();
      hits = 0;
      misses = 0;
      expirations = 0;
      evictions = 0;
    },
  };
}
