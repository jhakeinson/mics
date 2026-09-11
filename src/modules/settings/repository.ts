import { asc, eq, inArray, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { systemSettings } from "@/db/schema";
import { tenantOwned, tenantOwnedOrGlobal } from "@/db/tenant-scope";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

/**
 * `system_settings` (PRD §40, §58) — the platform's configuration rows and the
 * per-municipality values that layer over them (#75).
 *
 * Nothing here interprets a setting. The table's `value` is `jsonb` and the
 * keys belong to different features, so the module that owns a key is the only
 * thing that knows what a valid value for it looks like and parses it at its
 * own boundary (CODING_STANDARDS 2.4) — `src/modules/residents/thresholds.ts`
 * for §40's thresholds. This file's whole job is to hand back the two layers,
 * platform first, with the tenant predicate already on the query.
 *
 * The *read* predicate is `tenantOwnedOrGlobal`, which is the one query shape
 * that legitimately returns a row carrying no `municipality_id` (§29,
 * CODING_STANDARDS 1.2): the platform default is a row belonging to no tenant,
 * and a query filtered by the tenant alone would miss the fallback it
 * inherits. The tenant it filters by is the hostname-resolved one on the
 * context — no function here has a parameter that could name another (§14,
 * CODING_STANDARDS 1.1).
 *
 * The *write* predicate is plain `tenantOwned`, and the asymmetry is the point
 * (#76). A tenant inherits the platform default and must never be able to move
 * it: a municipal administrator configuring their own municipality through a
 * predicate that also matched the null-tenant row would be configuring every
 * municipality that inherits it. So the write reaches the tenant's own rows
 * and creates one where there was none, and the platform default is
 * `pnpm db:seed`'s alone.
 */

/** A settings row, as the table stores it. */
export type SystemSettingRecord = {
  key: string;
  /** Null for the platform default (§29's shape, applied to settings). */
  municipalityId: string | null;
  /**
   * `unknown`, not a parsed shape: the value's meaning belongs to the key's
   * owner, and a type asserted here would be a claim about a column nothing
   * has validated. §40's two keys hold numbers; a later phase's may not.
   */
  value: unknown;
  updatedAt: Date;
};

const RECORD_COLUMNS = {
  key: systemSettings.key,
  municipalityId: systemSettings.municipalityId,
  value: systemSettings.value,
  updatedAt: systemSettings.updatedAt,
};

/**
 * The rows that apply to this tenant for a named set of keys: the platform
 * defaults plus the tenant's own values, platform first.
 *
 * **One query for every key a caller needs, deliberately.** The caller that
 * resolves §40's thresholds needs two keys and is on the path of every
 * resident read, including a whole page of them (#77) — so the interface takes
 * a set rather than a key, and there is no single-key read here for a loop to
 * be built out of. Two layers times a handful of keys is a bounded row set,
 * not tenant data, so it is unpaginated (§82, CODING_STANDARDS 4.7).
 *
 * Platform first, so a caller folding the rows in order ends with the tenant's
 * own value having won. `nulls first` is explicit because Postgres puts them
 * last under `asc`.
 *
 * An empty `keys` returns no rows rather than every row: drizzle renders
 * `inArray(column, [])` as a false predicate, which is the honest answer to
 * "the values for none of the keys" and the one a caller iterating a computed
 * list wants.
 */
export async function listApplicableSettings(
  context: TenantRequestContext,
  db: SchemaDatabase,
  keys: readonly string[],
): Promise<SystemSettingRecord[]> {
  return db
    .select(RECORD_COLUMNS)
    .from(systemSettings)
    .where(
      tenantOwnedOrGlobal(context, systemSettings, inArray(systemSettings.key, [...keys])),
    )
    .orderBy(
      asc(systemSettings.key),
      sql`${systemSettings.municipalityId} asc nulls first`,
    );
}

/**
 * A key this tenant should hold a row for, and the value to create it at if it
 * does not (#76).
 *
 * `value` is the *seed*, not the write. It is the value already in effect for
 * the municipality — the platform default it inherits, or the environment's —
 * so creating the row asserts nothing new about the tenant's policy, and it is
 * overwritten by the caller's own write in the same transaction or rolled back
 * with it. `lockTenantSettings` explains why creating it at all is necessary.
 */
export type TenantSettingSeed = {
  readonly key: string;
  readonly value: unknown;
  /** §58's human note on the row, written only when the row is created. */
  readonly description?: string;
};

/**
 * The tenant's own rows for a set of keys, under a write lock, creating any
 * that are missing at the value already in effect (#76).
 *
 * Two things are true afterwards that a plain `SELECT … FOR UPDATE` could not
 * make true together, and it is `lockBranding`'s argument applied to a table
 * with several rows per tenant instead of one. The rows exist, so a first save
 * and a later edit are the same operation; and they are locked, so the before
 * value the audit row claims is the one the update is applied to — under READ
 * COMMITTED two administrators saving at once would otherwise both read the
 * same `previous` and the second entry would name values that were never
 * current (§46).
 *
 * The insert comes first for the same reason: a lock cannot be taken on a row
 * that is not there, so two administrators configuring a municipality for the
 * first time at once would both insert and one would fail on #75's unique
 * constraint. `onConflictDoNothing` on that constraint makes the second wait
 * for the first and then read what it wrote.
 *
 * The tenant is the resolved one, and it is *only* `tenantOwned` here — not
 * `tenantOwnedOrGlobal`, which the read above needs. A write must never reach
 * the platform default: a municipal administrator configuring their own
 * municipality would otherwise be configuring every municipality that inherits
 * it (§29, CODING_STANDARDS 1.1, 1.2).
 *
 * Only callable inside a transaction, which every caller is.
 */
export async function lockTenantSettings(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  seeds: readonly TenantSettingSeed[],
): Promise<SystemSettingRecord[]> {
  if (seeds.length === 0) {
    return [];
  }

  await tx
    .insert(systemSettings)
    .values(
      seeds.map((seed) => ({
        municipalityId: context.municipalityId,
        key: seed.key,
        value: seed.value,
        description: seed.description ?? null,
      })),
    )
    // #75's constraint, which is `NULLS NOT DISTINCT`; the rows above all
    // carry a municipality, so only the tenant's own row can conflict.
    .onConflictDoNothing({
      target: [systemSettings.municipalityId, systemSettings.key],
    });

  return tx
    .select(RECORD_COLUMNS)
    .from(systemSettings)
    .where(
      tenantOwned(
        context,
        systemSettings,
        inArray(systemSettings.key, seeds.map((seed) => seed.key)),
      ),
    )
    .orderBy(asc(systemSettings.key))
    .for("update");
}

/**
 * Writes one of the tenant's own settings rows and answers with it (#76).
 *
 * The row is the one `lockTenantSettings` created or locked: the predicate is
 * the same, the key is the same, and the lock is held for the rest of the
 * transaction. That ordering is the caller's to get right, so it is asserted
 * rather than assumed — see the throw below.
 *
 * `.update()` rather than an upsert, deliberately — the row is guaranteed to
 * exist by then, and Drizzle's `$onUpdate` on `updated_at` fires for an update
 * and not for the update branch of an `ON CONFLICT`, so a setting an
 * administrator edited would otherwise keep the timestamp of the transaction
 * that seeded it.
 */
export async function updateTenantSetting(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  key: string,
  value: unknown,
): Promise<SystemSettingRecord> {
  const [row] = await tx
    .update(systemSettings)
    .set({ value })
    .where(tenantOwned(context, systemSettings, eq(systemSettings.key, key)))
    .returning(RECORD_COLUMNS);

  if (row === undefined) {
    // `lockTenantSettings` seeds and holds the row, so reaching this means a
    // caller wrote a key it did not lock. A throw and not a `!`: the row is
    // the *caller's* invariant rather than this function's, and this module's
    // write is on the barrel, so a later caller can get the order wrong —
    // `undefined` typed as a record would then travel as a settings row that
    // does not exist (CODING_STANDARDS 2.1's reasoning, one layer in).
    throw new Error(`No settings row for ${key}; lock it before writing it`);
  }

  return row;
}
