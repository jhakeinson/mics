import { db } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { serverEnv } from "@/lib/env";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";

import { createFeatureFlagRowCache } from "./cache";
import { recordFeatureFlagCacheRead } from "./evaluation-scope";
import type { FeatureFlagSource } from "./provider";
import { listApplicableFeatureFlags } from "./repository";
import { logFeatureFlagStoreUnavailable } from "./telemetry";

/**
 * The provider's production source: §28's table, behind §34's cache.
 *
 * In its own file, because this is the only place in the application that
 * joins the OpenFeature provider to the database. Everything above it — the
 * accessor, the provider, §29's resolution — works on rows and can be tested
 * without one; everything below it is the repository (#48) and
 * the cache (#50), and neither knows the other exists.
 *
 * The pooled `db`, not `transactionalDb()`: evaluation is a single-statement
 * read, so it wants the pooler and has no transaction to open
 * (CODING_STANDARDS 4.3, 4.4).
 */

/**
 * The process's cache of tenants' rows (§34, §35).
 *
 * One instance for the runtime, created here because this is where the loader
 * lives. Exported so a test can start from an empty one — a cache is process
 * state, and a suite that wrote a row would otherwise be answered from the
 * request before it.
 */
export const featureFlagRowCache = createFeatureFlagRowCache({
  ttlMs: () => serverEnv().FEATURE_FLAG_CACHE_TTL_MS,
  onRead: recordFeatureFlagCacheRead,
});

/**
 * Municipality and environment, which is exactly what the rows depend on.
 *
 * Not the actor and not their role: §27's targeting is applied to the rows by
 * §29's resolution, per evaluation, from the context the request resolved to
 * (ADR-0009). So one cached entry answers every actor of one tenant, and a
 * role can still only narrow what that tenant's rows already allow — caching
 * this makes evaluation cheaper without making it less specific.
 */
function cacheKey(context: TenantRequestContext, environment: FeatureFlagEnvironment): string {
  return `${context.municipalityId}:${environment}`;
}

/**
 * The rows, from the cache or from Neon.
 *
 * The failure is caught only to log it (§86, CODING_STANDARDS 7.1) and is
 * rethrown unchanged: the OpenFeature SDK turns a provider's throw into the
 * caller's default value with an error reason, and the caller's default is the
 * registry's, which is §35's safe default. Swallowing it here and returning no
 * rows would reach the same answer by claiming the tenant has no flags — a
 * lie the resolution would then report as `DEFAULT` rather than as `ERROR`.
 *
 * A store that is down therefore degrades capability and does not break the
 * application: an endpoint consulting a flag behaves as though the capability
 * were off, and no request fails on account of it (ADR-0010).
 */
export const databaseFeatureFlags: FeatureFlagSource = async (context, environment) => {
  try {
    return await featureFlagRowCache.read(cacheKey(context, environment), () =>
      listApplicableFeatureFlags(context, db, environment),
    );
  } catch (cause) {
    logFeatureFlagStoreUnavailable(context, environment, cause);

    throw cause;
  }
};
