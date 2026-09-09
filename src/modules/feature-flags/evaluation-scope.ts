import { AsyncLocalStorage } from "node:async_hooks";

import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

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
};

const storage = new AsyncLocalStorage<FeatureFlagEvaluationScope>();

export function withFeatureFlagEvaluationScope<T>(
  scope: FeatureFlagEvaluationScope,
  run: () => Promise<T>,
): Promise<T> {
  return storage.run(scope, run);
}

/** The scope this evaluation is inside, or `null` if it is inside none. */
export function currentFeatureFlagEvaluationScope(): FeatureFlagEvaluationScope | null {
  return storage.getStore() ?? null;
}
