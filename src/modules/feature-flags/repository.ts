import { and, asc, eq, isNull, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { featureFlags } from "@/db/schema";
import { tenantOwnedOrGlobal } from "@/db/tenant-scope";
import type { PlatformContext } from "@/lib/api/platform-route";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";

/**
 * `feature_flags` (PRD §28, §29, §68) — the whole of the platform's access to
 * the table, both sides of it.
 *
 * This is the storage the OpenFeature provider sits on. No application module
 * reads it to answer "is this capability on": CODING_STANDARDS 5.1 says a
 * feature check goes through the OpenFeature client, so that the storage stays
 * replaceable, and `tests/unit/feature-flag-boundary.test.ts` pins the short
 * list of files allowed here. §36's administration is the other kind of
 * caller — it changes the configuration rather than consulting it, which no
 * evaluation abstraction could stand in for.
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
 * §36's administration reads and writes the same table from the other side.
 *
 * The evaluation path above answers "what applies to this tenant"; everything
 * below answers "what is configured, everywhere" and changes it. The two are
 * deliberately different queries against one table rather than one query with
 * a flag: the evaluation query carries a tenant predicate it must never lose
 * (CODING_STANDARDS 1.2), and a rollout view is by definition the read that
 * spans tenants. The reads that span them take a `PlatformContext`, so a
 * caller that has not passed `platformRoute`'s §21.4 check cannot construct
 * the argument — the same discipline
 * `src/modules/municipalities/repository.ts` uses for the one other table that
 * has no tenant of its own to filter by. The writes take one context wider
 * than that, because §36 delegates some of them to a municipal administrator;
 * see `FeatureFlagWriteContext` below for what still holds them to one row.
 */

/**
 * The authority a write to §28's configuration is made under: a platform
 * caller past §21.4, or a tenant caller writing its own municipality's row
 * (§36, #52).
 *
 * Be clear about what this type does and does not prove. It is a union of the
 * two contexts a route wrapper can hand out, so the callers who may reach a
 * write stay written down and a helper with no context at all cannot call one.
 * That is all: none of the three statements below reads it, and it cannot
 * distinguish one tenant's context from another's.
 *
 * What confines a delegated write to one row is where the row key comes from.
 * `./delegation.ts` builds it from `context.municipalityId` — the
 * hostname-resolved tenant — and has no parameter that could carry another
 * (CODING_STANDARDS 1.1); `tests/integration/delegated-feature-flag-administration.test.ts`
 * is what holds that. A platform caller may name any municipality, which is
 * §29's override and the one legitimate place an id is a parameter.
 */
export type FeatureFlagWriteContext = PlatformContext | TenantRequestContext;

/** A row as the administrator sees it: §28's columns, plus the id §46 records. */
export type FeatureFlagRow = FeatureFlagRecord & { id: string };

const ROW_COLUMNS = { id: featureFlags.id, ...RECORD_COLUMNS };

/** Identifies one row of §28's table: the three columns its constraint names. */
export type FeatureFlagRowKey = {
  key: string;
  /** Null for the platform-wide default (§29). */
  municipalityId: string | null;
  environment: FeatureFlagEnvironment;
};

/**
 * `municipality_id = $1`, or `municipality_id is null` for the global default.
 *
 * A helper because `eq(column, null)` is not `is null` in SQL and matches
 * nothing: the global row would silently be treated as absent, and every write
 * to it would insert a second one until §28's constraint refused it.
 */
function atRow(row: FeatureFlagRowKey) {
  return and(
    eq(featureFlags.key, row.key),
    eq(featureFlags.environment, row.environment),
    row.municipalityId === null
      ? isNull(featureFlags.municipalityId)
      : eq(featureFlags.municipalityId, row.municipalityId),
  );
}

/**
 * Every row configured for one key, across every tenant and environment —
 * §36's "view rollout status" and §83's reason for the index on `key`.
 *
 * No tenant predicate, and that is the point: the question is which
 * municipalities have this flag on, which cannot be answered from inside one.
 * Unpaginated for the reason `listMunicipalities` is (CODING_STANDARDS 4.7):
 * the row set is bounded by the platform's municipalities times §30's four
 * environments, not by tenant data.
 */
export async function listFeatureFlagRowsForKey(
  context: PlatformContext,
  db: SchemaDatabase,
  key: string,
): Promise<FeatureFlagRow[]> {
  return db
    .select(ROW_COLUMNS)
    .from(featureFlags)
    .where(eq(featureFlags.key, key))
    .orderBy(asc(featureFlags.environment), sql`${featureFlags.municipalityId} asc nulls first`);
}

/**
 * Every configured row there is, for the summary across §88's registry.
 *
 * One query rather than one per key: the whole table is the platform's
 * municipalities times the registry times the environments — the same bound as
 * above — and five sequential round trips to Neon to draw one screen is the
 * cost §82 asks not to pay.
 */
export async function listFeatureFlagRows(
  context: PlatformContext,
  db: SchemaDatabase,
): Promise<FeatureFlagRow[]> {
  return db
    .select(ROW_COLUMNS)
    .from(featureFlags)
    .orderBy(
      asc(featureFlags.key),
      asc(featureFlags.environment),
      sql`${featureFlags.municipalityId} asc nulls first`,
    );
}

/**
 * One row, under its write lock (`SELECT … FOR UPDATE`), or null if it does
 * not exist yet.
 *
 * The lock is what makes the before value an audit row claims the one the
 * write was applied to (§46): under READ COMMITTED two administrators toggling
 * the same flag would otherwise both read the same `previous`, and the second
 * row would record a transition that never happened. Only inside a transaction
 * is that true, which is why the only caller is one.
 */
export async function lockFeatureFlagRow(
  context: FeatureFlagWriteContext,
  db: SchemaDatabase,
  row: FeatureFlagRowKey,
): Promise<FeatureFlagRow | null> {
  const [found] = await db.select(ROW_COLUMNS).from(featureFlags).where(atRow(row)).limit(1).for("update");

  return found ?? null;
}

/** What a write sets: §28's two mutable columns. */
export type FeatureFlagValues = {
  enabled: boolean;
  config: Record<string, unknown> | null;
};

/**
 * Inserts the row, or returns null if another transaction created it first.
 *
 * `onConflictDoNothing` rather than an upsert, and the null is not a failure:
 * a concurrent writer's insert blocks this one on §28's unique index until it
 * commits, and the caller then takes the lock on the row that won and applies
 * its change as an update. Upserting instead would commit a value derived from
 * a row this transaction never read, and audit it as a creation.
 */
export async function insertFeatureFlagRow(
  context: FeatureFlagWriteContext,
  db: SchemaDatabase,
  row: FeatureFlagRowKey,
  values: FeatureFlagValues,
): Promise<FeatureFlagRow | null> {
  const [inserted] = await db
    .insert(featureFlags)
    .values({ ...row, ...values })
    .onConflictDoNothing({
      target: [featureFlags.municipalityId, featureFlags.environment, featureFlags.key],
    })
    .returning(ROW_COLUMNS);

  return inserted ?? null;
}

/**
 * Applies §28's two mutable columns to a row the caller already holds the lock
 * on. `key`, `municipality_id` and `environment` are not writable: moving a
 * row between layers or environments would be a different rollout wearing the
 * previous one's audit history.
 */
export async function updateFeatureFlagRow(
  context: FeatureFlagWriteContext,
  db: SchemaDatabase,
  id: string,
  values: FeatureFlagValues,
): Promise<FeatureFlagRow | null> {
  const [updated] = await db
    .update(featureFlags)
    .set(values)
    .where(eq(featureFlags.id, id))
    .returning(ROW_COLUMNS);

  return updated ?? null;
}
