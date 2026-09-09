import { AsyncLocalStorage } from "node:async_hooks";

import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

import type { FeatureFlagRecord } from "./repository";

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

export type FeatureFlagEvaluationScope = {
  readonly context: TenantRequestContext;
  readonly environment: FeatureFlagEnvironment;
  /**
   * The rows this scope has already read, if it has.
   *
   * Not the cache §34 asks for — that is #50, and it spans requests and has a
   * TTL. This is narrower and is about correctness rather than load: one
   * accessor call asks the provider twice, once for `enabled` and once for
   * §28's `config`, and two reads could straddle an administrator's write and
   * report a capability's on-ness with the other configuration's parameters.
   * Memoized per scope, the pair cannot tear.
   */
  readonly read: { rows?: Promise<readonly FeatureFlagRecord[]> };
};

const storage = new AsyncLocalStorage<FeatureFlagEvaluationScope>();

/**
 * Runs `evaluate` with this tenant's context bound to it.
 *
 * A scope already open for the same context and environment is reused rather
 * than nested, so evaluating every declared key for one request reads the
 * tenant's rows once instead of once per key. Identity, not equality: two
 * contexts that happen to name the same tenant are still two requests, and
 * sharing a read between them would be sharing more than the rows.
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

  return storage.run({ context, environment, read: {} }, evaluate);
}

/** The scope this evaluation is inside, or `null` if it is inside none. */
export function currentFeatureFlagEvaluationScope(): FeatureFlagEvaluationScope | null {
  return storage.getStore() ?? null;
}

/**
 * The tenant's applicable rows, read at most once per scope.
 *
 * A rejected read is memoized with the rest: a store that is down for the
 * boolean is down for the config, and reporting the failure twice would only
 * double the log line #50 adds.
 */
export function scopedFeatureFlagRows(
  scope: FeatureFlagEvaluationScope,
  read: (
    context: TenantRequestContext,
    environment: FeatureFlagEnvironment,
  ) => Promise<readonly FeatureFlagRecord[]>,
): Promise<readonly FeatureFlagRecord[]> {
  scope.read.rows ??= read(scope.context, scope.environment);

  return scope.read.rows;
}
