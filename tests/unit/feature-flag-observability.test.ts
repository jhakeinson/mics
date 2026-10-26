import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { FEATURE_FLAG_KEYS, type FeatureFlagKey } from "@/lib/feature-flags/registry";
import type { LogRecord } from "@/lib/logging/logger";
import type { FeatureFlagRecord } from "@/modules/feature-flags/repository";

/**
 * §34's two cache layers and §35's failure behaviour, over the production
 * wiring: the real accessor, the real provider, the real SDK and the real
 * cache, with the repository — the one thing that would touch Neon — replaced.
 *
 * The cache's own bounds are `tests/unit/feature-flag-cache.test.ts`, where the
 * clock is an argument. What is tested here is what the layers add up to at a
 * call site: one query per request, one cost line per accessor scope, and an
 * unreachable store degrading capability instead of failing (ADR-0010).
 */

const SAN_ROQUE = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const EXAMPLE_CITY = "0192f0e1-4c2a-7f3b-8a11-000000000002";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

/**
 * §30's environment and §34's lifetime are server configuration, and the unit
 * project deliberately loads none. `info` is `LOG_LEVEL`'s own default, so the
 * assertions below are about what a deployment actually logs (§86).
 */
const env = vi.hoisted(() => ({
  FEATURE_FLAG_ENVIRONMENT: "test",
  FEATURE_FLAG_FAILSAFE_DEFAULT: false,
  FEATURE_FLAG_CACHE_TTL_MS: 30_000,
  LOG_LEVEL: "info",
}));

vi.mock("@/lib/env", () => ({ serverEnv: () => env }));

/**
 * The client, replaced because it opens its connection from `DATABASE_URL` at
 * import time. Nothing reaches it: the repository below never uses it.
 */
vi.mock("@/db/client", () => ({ db: {} }));

/**
 * The repository, which is the layer under the cache. Replacing this and not
 * the source is the point: the cache, the key it builds and the failure log all
 * belong to `source.ts`, and a test that replaced the source would test none of
 * them.
 */
const query = vi.hoisted(() => vi.fn());

vi.mock("@/modules/feature-flags/repository", () => ({
  listApplicableFeatureFlags: (...args: unknown[]) => query(...args),
}));

const { evaluateFeatureFlag, evaluateFeatureFlags, registerFeatureFlagProvider } = await import(
  "@/modules/feature-flags"
);
const { resetFeatureFlagProvider } = await import("@/modules/feature-flags/accessor");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");

function row(values: Partial<FeatureFlagRecord> = {}): FeatureFlagRecord {
  return {
    key: "household_registry",
    municipalityId: null,
    environment: "test",
    enabled: false,
    config: null,
    updatedAt: new Date("2026-09-07T20:00:00.000Z"),
    ...values,
  };
}

function contextFor(overrides: Partial<RequestContext> = {}): TenantRequestContext {
  return {
    municipalityId: SAN_ROQUE,
    clerkUserId: "user_2admin",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: "org:municipal_admin",
    permissions: [],
    scope: { kind: "MUNICIPALITY" },
    correlationId: CORRELATION_ID,
    ipAddress: null,
    userAgent: "vitest",
    ...overrides,
  } satisfies RequestContext as TenantRequestContext;
}

/** The lines the logger wrote, parsed back out of its one-JSON-object sink. */
let lines: LogRecord[] = [];

function linesFor(message: string): LogRecord[] {
  return lines.filter((line) => line.message === message);
}

const costLines = () => linesFor("Feature flag evaluation cost");
const failureLines = () =>
  linesFor("Feature flag store unreachable; evaluation degrades to the safe default");

beforeEach(async () => {
  await resetFeatureFlagProvider();
  featureFlagRowCache.clear();

  env.FEATURE_FLAG_CACHE_TTL_MS = 30_000;

  query.mockReset();
  query.mockResolvedValue([row({ municipalityId: SAN_ROQUE, enabled: true })]);

  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(JSON.parse(String(line)) as LogRecord);
  });

  registerFeatureFlagProvider();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await resetFeatureFlagProvider();
});

describe("one request, one query (§34's request memo)", () => {
  it("queries at most once however many times the request evaluates", async () => {
    // The TTL layer is switched off, so the memo is the only thing that could
    // be answering — this is the layer the ticket asks for by itself.
    env.FEATURE_FLAG_CACHE_TTL_MS = 0;

    const context = contextFor();

    expect((await evaluateFeatureFlag(context, "household_registry")).enabled).toBe(true);
    expect((await evaluateFeatureFlag(context, "household_registry")).enabled).toBe(true);
    expect((await evaluateFeatureFlag(context, "bulk_import")).enabled).toBe(false);
    await evaluateFeatureFlags(context);

    expect(query).toHaveBeenCalledTimes(1);
  });

  it("misses the memo for a context derived after resolution, and still answers", async () => {
    env.FEATURE_FLAG_CACHE_TTL_MS = 0;

    const context = contextFor();
    // What `requireScope` hands back: the same request, a new object. The memo
    // is keyed on identity, so this costs a query rather than an answer — the
    // cost is recorded here so it stays known (see `evaluation-scope.ts`).
    const derived = { ...context } as typeof context;

    expect((await evaluateFeatureFlag(context, "household_registry")).enabled).toBe(true);
    expect((await evaluateFeatureFlag(derived, "household_registry")).enabled).toBe(true);

    expect(query).toHaveBeenCalledTimes(2);
  });

  it("does not answer one request from another's memo", async () => {
    env.FEATURE_FLAG_CACHE_TTL_MS = 0;

    await evaluateFeatureFlag(contextFor(), "household_registry");
    await evaluateFeatureFlag(contextFor(), "household_registry");

    // Two contexts are two requests, even for one tenant: the memo is keyed on
    // the resolved context object, so it cannot outlive the request that owns
    // it.
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe("the next request, no query (§34's TTL map)", () => {
  it("answers a second request for the same tenant from the cache", async () => {
    await evaluateFeatureFlag(contextFor(), "household_registry");
    const second = await evaluateFeatureFlag(contextFor(), "household_registry");

    expect(query).toHaveBeenCalledTimes(1);
    expect(second.enabled).toBe(true);
  });

  it("still queries for a tenant it has not cached", async () => {
    await evaluateFeatureFlag(contextFor(), "household_registry");
    await evaluateFeatureFlag(contextFor({ municipalityId: EXAMPLE_CITY }), "household_registry");

    // The key is the municipality and the environment, so a hit for one tenant
    // is never a hit for another (CODING_STANDARDS 1.2).
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe("what a request reports (§35, §86, CODING_STANDARDS 7.3)", () => {
  it("logs one line per request, under that request's correlation id", async () => {
    await evaluateFeatureFlags(contextFor());

    // Five keys, ten evaluations, one line: the request is the unit of cost.
    expect(costLines()).toHaveLength(1);
    expect(costLines()[0]).toMatchObject({
      level: "info",
      correlationId: CORRELATION_ID,
      environment: "test",
      municipalityId: SAN_ROQUE,
    });
  });

  it("reports the hit and miss counts of the read and of the process", async () => {
    await evaluateFeatureFlag(contextFor(), "household_registry");
    await evaluateFeatureFlag(contextFor(), "household_registry");

    expect(costLines()[0]).toMatchObject({
      reads: { memoHits: 1, cacheHits: 0, cacheMisses: 1 },
      cache: { outcome: "MISS", ttlMs: 30_000, hits: 0, misses: 1, entries: 1 },
    });
    // The second request pays nothing, and the counters say so — which is what
    // makes a hit rate readable from one line (§35).
    expect(costLines()[1]).toMatchObject({
      reads: { memoHits: 1, cacheHits: 1, cacheMisses: 0 },
      cache: { outcome: "HIT", hits: 1, misses: 1 },
    });
  });

  it("measures full accessor latency and evaluation counts at INFO", async () => {
    vi.spyOn(performance, "now").mockReturnValueOnce(10).mockReturnValueOnce(35);
    await evaluateFeatureFlags(contextFor());

    expect(costLines()).toEqual([expect.objectContaining({
      event: "feature_flags.evaluation",
      level: "info",
      durationMs: 25,
      evaluations: { total: FEATURE_FLAG_KEYS.length * 2, failures: 0 },
    })]);
  });

  it("counts SDK errors even when the provider cannot consult the cache", async () => {
    const result = await evaluateFeatureFlag(contextFor(), "unknown_key" as FeatureFlagKey);

    expect(result.enabled).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(costLines()).toEqual([expect.objectContaining({
      level: "info",
      evaluations: { total: 2, failures: 2 },
      reads: { memoHits: 0, cacheHits: 0, cacheMisses: 0 },
    })]);
    expect(costLines()[0]).not.toHaveProperty("cache");
  });

  it("says nothing about a request that evaluated nothing", async () => {
    expect(costLines()).toHaveLength(0);
  });
});

describe("an unreachable store (§35, ADR-0010)", () => {
  beforeEach(() => {
    query.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1:5432 "feature_flags"'));
  });

  it("returns the safe default rather than failing", async () => {
    const evaluation = await evaluateFeatureFlag(contextFor(), "household_registry");

    // The registry's default for every declared key is `false`
    // (CODING_STANDARDS 5.2), and an absent config is `null`.
    expect(evaluation).toEqual({ key: "household_registry", enabled: false, config: null });
  });

  it("degrades every declared key without throwing", async () => {
    const evaluations = await evaluateFeatureFlags(contextFor());

    // Derived from the registry rather than a literal: §35's failsafe is about
    // *every* declared key, so a key added to §88 is covered by being declared.
    expect(evaluations).toHaveLength(FEATURE_FLAG_KEYS.length);
    expect(evaluations.every((evaluation) => evaluation.enabled === false)).toBe(true);
  });

  it("logs the failure once per request, not once per evaluation", async () => {
    await evaluateFeatureFlags(contextFor());

    expect(query).toHaveBeenCalledTimes(1);
    expect(failureLines()).toHaveLength(1);
  });

  it("reports an actionable outage without driver messages or secrets", async () => {
    await evaluateFeatureFlag(contextFor(), "household_registry");

    expect(failureLines()[0]).toMatchObject({
      level: "error",
      correlationId: CORRELATION_ID,
      environment: "test",
      municipalityId: SAN_ROQUE,
      event: "feature_flags.store_unavailable",
      failureReason: "STORE_UNAVAILABLE",
      thrownType: "Error",
    });
    expect(failureLines()[0]?.errorMessage).toBe("An unexpected operation failed");
    expect(failureLines()[0]).not.toHaveProperty("stack");
    expect(JSON.stringify(lines)).not.toContain("10.0.0.1");
  });

  it("retries the next request rather than caching the outage", async () => {
    await evaluateFeatureFlag(contextFor(), "household_registry");

    query.mockResolvedValue([row({ municipalityId: SAN_ROQUE, enabled: true })]);

    // The store came back inside the TTL, and the capability comes back with
    // it: a cached rejection would have kept it off for the whole window.
    expect((await evaluateFeatureFlag(contextFor(), "household_registry")).enabled).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("reports the failed read as a miss rather than losing it", async () => {
    await evaluateFeatureFlag(contextFor(), "household_registry");

    expect(costLines()[0]).toMatchObject({
      reads: { memoHits: 1, cacheHits: 0, cacheMisses: 1 },
      evaluations: { total: 2, failures: 2 },
      event: "feature_flags.evaluation",
      durationMs: expect.any(Number),
    });
  });

  it("counts fallback errors again when a later accessor reuses the failed memo", async () => {
    const context = contextFor();
    await evaluateFeatureFlag(context, "household_registry");
    await evaluateFeatureFlag(context, "household_registry");

    expect(query).toHaveBeenCalledTimes(1);
    expect(failureLines()).toHaveLength(1);
    expect(costLines()).toHaveLength(2);
    expect(costLines()[1]).toMatchObject({
      evaluations: { total: 2, failures: 2 },
      reads: { memoHits: 2, cacheHits: 0, cacheMisses: 0 },
    });
  });

  it("never logs driver payloads, credentials or arbitrary thrown values", async () => {
    const secret = "postgres://operator:password@private-db/residents?name=private-name";
    query.mockRejectedValue({ connection: secret, resident: secret });
    await evaluateFeatureFlag(contextFor(), "household_registry");
    expect(failureLines()[0]).toMatchObject({ thrownType: "object" });
    expect(JSON.stringify(lines)).not.toContain(secret);
  });
});
