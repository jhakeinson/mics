import { asc, inArray, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { systemSettings } from "@/db/schema";
import { tenantOwnedOrGlobal } from "@/db/tenant-scope";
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
 * The predicate is `tenantOwnedOrGlobal`, which is the one query shape that
 * legitimately returns a row carrying no `municipality_id` (§29,
 * CODING_STANDARDS 1.2): the platform default is a row belonging to no tenant,
 * and a query filtered by the tenant alone would miss the fallback it
 * inherits. The tenant it filters by is the hostname-resolved one on the
 * context — no function here has a parameter that could name another (§14,
 * CODING_STANDARDS 1.1).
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
