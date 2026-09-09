import { and, asc, eq, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { featureFlags } from "@/db/schema";
import { tenantOwnedOrGlobal } from "@/db/tenant-scope";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";

/**
 * `feature_flags`, read (PRD §28, §29, §68).
 *
 * This is the storage the OpenFeature provider will sit on. No application
 * module calls it: CODING_STANDARDS 5.1 says a feature check goes through the
 * OpenFeature client, so that the storage stays replaceable. The only caller
 * is the provider the next ticket adds.
 *
 * Nothing here decides whether a flag is on. It hands back the layers §29
 * describes — the platform-wide default and the tenant's override — and the
 * evaluation resolves them. Keeping the layering out of the query is what lets
 * the provider report *which* layer answered, which §36's rollout view needs.
 */

/** A flag row, as §28 stores it. */
export type FeatureFlagRecord = {
  key: string;
  /** Null for the platform-wide default (§29). */
  municipalityId: string | null;
  environment: FeatureFlagEnvironment;
  enabled: boolean;
  /**
   * `unknown`, not a parsed shape: §28's `config` is per-feature JSON, so the
   * feature that owns the key is the only thing that knows what a valid
   * configuration looks like, and it parses it at its own boundary
   * (CODING_STANDARDS 2.4). A type asserted here would be a claim about a
   * column nothing has validated.
   */
  config: unknown;
  updatedAt: Date;
};

const RECORD_COLUMNS = {
  key: featureFlags.key,
  municipalityId: featureFlags.municipalityId,
  environment: featureFlags.environment,
  enabled: featureFlags.enabled,
  config: featureFlags.config,
  updatedAt: featureFlags.updatedAt,
};

/**
 * The rows that apply to this tenant in one environment: the platform-wide
 * defaults plus the tenant's own overrides, global first.
 *
 * The predicate is `tenantOwnedOrGlobal`, so the only rows outside the
 * tenant's own are the ones belonging to no tenant (CODING_STANDARDS 1.2), and
 * the tenant it filters by is the hostname-resolved one the context carries —
 * there is no parameter that could name another (1.1).
 *
 * The environment is a parameter rather than read from `serverEnv()` here
 * because §30 gives it one trustworthy origin, server configuration, and the
 * provider is where that is read once; a repository that reached for the
 * environment itself could not be tested against another one.
 *
 * Global first, so a caller folding the rows in order ends with the override
 * having won, and unpaginated: the row set is bounded by the registry's five
 * keys times two layers, not by tenant data (§82, CODING_STANDARDS 4.7).
 */
export async function listApplicableFeatureFlags(
  context: TenantRequestContext,
  db: SchemaDatabase,
  environment: FeatureFlagEnvironment,
): Promise<FeatureFlagRecord[]> {
  return db
    .select(RECORD_COLUMNS)
    .from(featureFlags)
    .where(
      tenantOwnedOrGlobal(context, featureFlags, eq(featureFlags.environment, environment)),
    )
    // `nulls first` is explicit because Postgres puts them last under `asc`,
    // and the null `municipality_id` is the global default the overrides layer
    // over.
    .orderBy(asc(featureFlags.key), sql`${featureFlags.municipalityId} asc nulls first`);
}

/**
 * One key's applicable rows, for the same tenant and environment: the same
 * read, narrowed to the flag being evaluated.
 *
 * Takes a `string` rather than a `FeatureFlagKey` so a key that has left the
 * registry is still readable — the column stores text for that reason — and
 * because an evaluation for an undeclared key is a real request the provider
 * answers with §35's failsafe rather than a compile error it cannot get.
 */
export async function findApplicableFeatureFlag(
  context: TenantRequestContext,
  db: SchemaDatabase,
  environment: FeatureFlagEnvironment,
  key: string,
): Promise<FeatureFlagRecord[]> {
  return db
    .select(RECORD_COLUMNS)
    .from(featureFlags)
    .where(
      tenantOwnedOrGlobal(
        context,
        featureFlags,
        and(eq(featureFlags.environment, environment), eq(featureFlags.key, key)),
      ),
    )
    .orderBy(sql`${featureFlags.municipalityId} asc nulls first`);
}
