import type { SchemaDatabase } from "@/db/client";
import { serverEnv } from "@/lib/env";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { requestLogger } from "@/lib/logging/server";
import { listApplicableSettings } from "@/modules/settings";

import { residentCalendarToday } from "./calendar";
import {
  classificationThresholdValue,
  type ClassificationThresholds,
  type ResidentClassificationBasis,
} from "./classification";

/**
 * Where §40's thresholds come from for one municipality (PRD §40; #75).
 *
 * Three layers, most specific first:
 *
 * 1. **The municipality's own `system_settings` row.** #76 is the surface that
 *    writes it; this is the path it will exercise.
 * 2. **The platform default row** — the same key with a null
 *    `municipality_id`, which `pnpm db:seed` writes.
 * 3. **The environment**, `RESIDENT_MINOR_MAX_AGE` and
 *    `RESIDENT_SENIOR_MIN_AGE` in `serverEnv()`.
 *
 * The environment is last and is not dead code: it is what configures the
 * application before a database exists, so a deployment whose settings rows
 * have not been seeded classifies residents by §40's defaults rather than
 * failing. Each layer answers per *key*, not as a pair — a municipality that
 * has moved only its senior age keeps the platform's minor age rather than
 * inheriting neither.
 *
 * A municipality that has never been configured therefore behaves exactly as
 * it did before this ticket: no tenant row, the seeded platform row answers,
 * and it holds §40's own 17 and 60.
 */

/** §40's minor threshold, as `system_settings` keys it. */
export const MINOR_MAX_AGE_SETTING = "resident.minor_max_age";
/** §40's senior citizen threshold, likewise. */
export const SENIOR_MIN_AGE_SETTING = "resident.senior_min_age";

/** Both of §40's keys, for the one query that reads them. */
export const CLASSIFICATION_THRESHOLD_SETTINGS = [
  MINOR_MAX_AGE_SETTING,
  SENIOR_MIN_AGE_SETTING,
] as const;

/**
 * The value for one key, taking the tenant's own row over the platform's, and
 * ignoring a row whose value is not a threshold.
 *
 * The rows arrive platform-first from `listApplicableSettings`, so the last
 * usable one wins. A malformed value is skipped rather than thrown on: this is
 * on the read path of every resident, and one bad row must not take a
 * municipality's registry down — it falls through to the layer behind it,
 * which is the same behaviour as having written no row at all. The reason it
 * is not silent is what it returns beside the value: the scopes it refused,
 * for the caller to log.
 */
function thresholdFrom(
  rows: readonly { key: string; municipalityId: string | null; value: unknown }[],
  key: string,
): { value: number | null; rejected: string[] } {
  let value: number | null = null;
  const rejected: string[] = [];

  for (const row of rows) {
    if (row.key !== key) {
      continue;
    }

    const parsed = classificationThresholdValue.safeParse(row.value);

    if (parsed.success) {
      value = parsed.data;
    } else {
      rejected.push(row.municipalityId === null ? `${key} (platform)` : key);
    }
  }

  return { value, rejected };
}

/**
 * §40's thresholds for the hostname-resolved tenant, and today's date, in one
 * query.
 *
 * One query for both keys, and one call per request. The two thresholds are
 * read together rather than separately so a page cannot resolve them either
 * side of an administrator's write and classify one row's age against a
 * threshold pair that never existed.
 *
 * `db` is a parameter rather than reached for, like every other repository
 * caller in this module: a route handler reading a resident hands in the
 * pooled client, and a test hands in its own (CODING_STANDARDS 4.3).
 */
export async function resolveClassificationBasis(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<ResidentClassificationBasis> {
  const rows = await listApplicableSettings(
    context,
    db,
    CLASSIFICATION_THRESHOLD_SETTINGS,
  );

  const environment = serverEnv();
  const minor = thresholdFrom(rows, MINOR_MAX_AGE_SETTING);
  const senior = thresholdFrom(rows, SENIOR_MIN_AGE_SETTING);

  const thresholds: ClassificationThresholds = {
    minorMaxAge: minor.value ?? environment.RESIDENT_MINOR_MAX_AGE,
    seniorMinAge: senior.value ?? environment.RESIDENT_SENIOR_MIN_AGE,
  };

  const rejected = [...minor.rejected, ...senior.rejected];

  if (rejected.length > 0) {
    // The operator's problem, not the reader's: the page still renders, under
    // the layer behind the bad row (§85, CODING_STANDARDS 7.1). The key is
    // named and the value is not — it is a number, but logging a tenant's
    // configuration verbatim is a habit worth not starting.
    const logger = await requestLogger();

    logger.warn("Ignored a classification threshold that is not a valid age", {
      settings: rejected,
    });
  }

  return { thresholds, asOf: residentCalendarToday() };
}
