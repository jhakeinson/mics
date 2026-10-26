import { AsyncLocalStorage } from "node:async_hooks";

import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";

import type { FeatureFlagCacheReport, FeatureFlagRows } from "./cache";
import { reportFeatureFlagEvaluationCost } from "./telemetry";

/**
 * The resolved context one evaluation runs under, bound to the async call
 * rather than to the provider.
 *
 * This exists because §31 and §35 pull in opposite directions. The provider is
 * registered *once* for the server runtime, so it cannot hold a request's
 * tenant; but the rows it reads must be fetched with the resolved
 * `TenantRequestContext` that ADR-0002 and CODING_STANDARDS 1.2 require of
 * every tenant-owned query, and OpenFeature's evaluation context cannot carry
 * one — the SDK merges the global, client and invocation contexts into a plain
 * map of targeting data before a provider sees it (§30), which is all it is
 * for.
 *
 * So the accessor binds the context to the async call and the provider reads
 * it back. `AsyncLocalStorage` and not a module-level variable: the process
 * serves every tenant's requests concurrently, and a value parked in a module
 * would be one request's tenant answering another's evaluation — the worst
 * version of the leak §15 is about. The storage is entered and left around one
 * accessor call, so there is no window in which it holds a tenant nobody is
 * asking about.
 *
 * An evaluation that reaches the provider outside a scope has no tenant it can
 * prove, and resolves to the safe default rather than guessing one (§35).
 */

/**
 * What this scope's evaluations cost, for the line §35 asks for.
 *
 * Per scope and not per process: the process's counters live in the cache
 * itself, and what a correlation id wants beside them is what *this* request
 * did.
 */
export type FeatureFlagReadTally = {
  /** Evaluations answered from the request memo, at no cost at all. */
  memoHits: number;
  /** Reads the TTL map answered without a query (§34). */
  cacheHits: number;
  /** Reads that reached the store. */
  cacheMisses: number;
  /**
   * The cache's own report for this scope's read — the last one, though a
   * scope performs at most one. Absent when every evaluation was a memo hit
   * and the cache was never consulted.
   */
  lastCacheRead?: FeatureFlagCacheReport;
};

export type FeatureFlagEvaluationScope = {
  readonly context: TenantRequestContext;
  readonly environment: FeatureFlagEnvironment;
  readonly reads: FeatureFlagReadTally;
  readonly startedAt: number;
  readonly evaluations: { total: number; failures: number };
};

/**
 * One storage per *process*, not per module instance — and the distinction is
 * load-bearing rather than defensive (#73).
 *
 * Next gives a server component and a route handler separate module graphs, so
 * `@/modules/feature-flags` is instantiated more than once in one server. The
 * OpenFeature provider, though, is registered into the SDK's single global
 * registry, so the *last* instance to register is the one that answers every
 * evaluation from then on. With an `AsyncLocalStorage` per module instance
 * that combination silently fails closed: a page enters its own instance's
 * scope, the provider — belonging to whichever instance registered last, in
 * practice a route handler — reads its own empty one, finds no tenant it can
 * prove, and resolves §35's safe default. Every capability then reads as
 * switched off on that page, with no error anywhere: the page 404s and looks
 * exactly like a municipality that does not have the module.
 *
 * `Symbol.for` is the process-wide symbol registry, so every instance of this
 * file resolves the same key and therefore the same storage. Nothing about the
 * tenancy guarantee changes — the storage still holds one request's scope for
 * the duration of one accessor call, and the scope is still entered and left
 * around it; what changes is that the instance reading it is the instance that
 * wrote it. `tests/unit/feature-flag-evaluation-scope-sharing.test.ts` pins it
 * by loading this module twice.
 */
const STORAGE_KEY = Symbol.for("mics.feature-flags.evaluation-scope");

type ScopeRegistry = {
  [STORAGE_KEY]?: AsyncLocalStorage<FeatureFlagEvaluationScope>;
};

const registry = globalThis as typeof globalThis & ScopeRegistry;

const storage = (registry[STORAGE_KEY] ??=
  new AsyncLocalStorage<FeatureFlagEvaluationScope>());

/**
 * The first of §34's two cache layers: the rows one request has already read.
 *
 * Keyed on the resolved context *object*, which is the request's identity —
 * the pipeline resolves one per request and hands the same one to every call
 * site — so an entry lives exactly as long as the request does. A `WeakMap`
 * and not a map of ids: the request ends, the context becomes unreachable, and
 * the entry goes with it. There is nothing to expire and nothing to bound,
 * which is why this layer has neither.
 *
 * Keyed on the context and not on the municipality id for the tenancy reason
 * as well: two requests naming the same municipality are still two requests,
 * and an id-keyed memo would be a cross-request cache pretending to be a
 * per-request one. The cache that genuinely spans requests is `./cache.ts`,
 * where the sharing is the point and is bounded in time.
 *
 * It survives more than one accessor call, which the scope above does not: two
 * `evaluateFeatureFlag` calls in one request are two scopes, and it is this
 * memo that makes the second of them free.
 *
 * The identity it rests on is the pipeline's to keep. A *derived* context —
 * `requireScope` returns `{ ...context, scope }`, a new object — is not the one
 * the memo holds, so evaluating from one misses this layer and is answered by
 * the TTL map behind it. That costs a query and a log line; it cannot cost a
 * wrong answer, because every layer is keyed by something the request resolved
 * to. `tests/unit/feature-flag-observability.test.ts` pins the behaviour so it
 * stays a known cost rather than a surprise.
 */
const requestMemo = new WeakMap<
  TenantRequestContext,
  Map<FeatureFlagEnvironment, Promise<FeatureFlagRows>>
>();

/**
 * Runs `evaluate` with this tenant's context bound to it.
 *
 * A scope already open for the same context and environment is reused rather
 * than nested, so evaluating every declared key for one request keeps one
 * tally rather than one per key. Identity, not equality: two contexts that
 * happen to name the same tenant are still two requests.
 *
 * The outermost scope reports what it cost as it unwinds — in a `finally`, so
 * a failed evaluation is still accounted for, which is the case an operator
 * most wants the numbers from.
 */
export function withFeatureFlagEvaluationScope<T>(
  context: TenantRequestContext,
  environment: FeatureFlagEnvironment,
  evaluate: () => Promise<T>,
): Promise<T> {
  const open = storage.getStore();

  if (open?.context === context && open.environment === environment) {
    return evaluate();
  }

  const scope: FeatureFlagEvaluationScope = {
    context,
    environment,
    reads: { memoHits: 0, cacheHits: 0, cacheMisses: 0 },
    startedAt: performance.now(),
    evaluations: { total: 0, failures: 0 },
  };

  return storage.run(scope, async () => {
    try {
      return await evaluate();
    } finally {
      reportFeatureFlagEvaluationCost(scope);
    }
  });
}

/** The scope this evaluation is inside, or `null` if it is inside none. */
export function currentFeatureFlagEvaluationScope(): FeatureFlagEvaluationScope | null {
  return storage.getStore() ?? null;
}

/**
 * Records what the TTL map made of a read, on whichever scope asked for it.
 *
 * Wired to the cache in `./source.ts` rather than called by it: the cache
 * knows nothing about a request, and this knows nothing about a clock.
 * A read from outside a scope — a script, a warm-up — is counted by the
 * cache's own totals and has no request to attribute.
 */
export function recordFeatureFlagCacheRead(report: FeatureFlagCacheReport): void {
  const scope = storage.getStore();

  if (scope === undefined) {
    return;
  }

  if (report.outcome === "HIT") {
    scope.reads.cacheHits += 1;
  } else {
    scope.reads.cacheMisses += 1;
  }

  scope.reads.lastCacheRead = report;
}

/**
 * The tenant's applicable rows, read at most once per request.
 *
 * A rejected read is memoized with the rest: a store that is down for the
 * boolean is down for the config, and reporting the failure twice would only
 * double the log line. It is also what keeps the pair of them from tearing —
 * one accessor call asks the provider twice, once for `enabled` and once for
 * §28's `config`, and two reads could straddle an administrator's write and
 * report a capability's on-ness with the other configuration's parameters.
 */
export function scopedFeatureFlagRows(
  scope: FeatureFlagEvaluationScope,
  read: (
    context: TenantRequestContext,
    environment: FeatureFlagEnvironment,
  ) => Promise<FeatureFlagRows>,
): Promise<FeatureFlagRows> {
  let byEnvironment = requestMemo.get(scope.context);

  if (byEnvironment === undefined) {
    byEnvironment = new Map();
    requestMemo.set(scope.context, byEnvironment);
  }

  const memoized = byEnvironment.get(scope.environment);

  if (memoized !== undefined) {
    scope.reads.memoHits += 1;

    return memoized;
  }

  const rows = read(scope.context, scope.environment);

  byEnvironment.set(scope.environment, rows);

  return rows;
}
