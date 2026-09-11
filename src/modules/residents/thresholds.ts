import type { SchemaDatabase } from "@/db/client";
import { serverEnv } from "@/lib/env";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { requestLogger } from "@/lib/logging/server";
import {
  decideSetting,
  listApplicableSettings,
  type DecidedSetting,
} from "@/modules/settings";

import { residentCalendarToday } from "./calendar";
import {
  classificationThresholdValue,
  type ClassificationThresholds,
  type ResidentClassificationBasis,
} from "./classification";

/**
 * Where §40's thresholds come from for one municipality (PRD §40; #75, #76,
 * #98).
 *
 * Three layers, most specific first:
 *
 * 1. **The municipality's own `system_settings` row.**
 *    `./threshold-administration.ts` is what writes it (#76).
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
 * Which of the three layers above answered for one key (#76).
 *
 * Published rather than kept internal because it is the difference between
 * "this municipality chose 21" and "21 is what it inherits", which is the
 * whole of what an administrator opening the settings page is deciding about
 * — the same reading §36's delegated flag surface publishes as `overridden`.
 */
export type ClassificationThresholdSource = "MUNICIPALITY" | "PLATFORM" | "ENVIRONMENT";

/**
 * One of §40's two numbers, with the layer it came from.
 *
 * The value and its provenance and nothing else. The deciding row's
 * `updated_at` is deliberately not carried: §46's trail is where "when did
 * this change and who changed it" is answered, and a timestamp beside the
 * number would be a second, weaker account of the same fact — one that says
 * nothing about the actor and goes stale against the row it was read from.
 */
export type ResolvedThreshold = {
  readonly value: number;
  readonly source: ClassificationThresholdSource;
};

/**
 * §40's pair for one municipality, each value with its provenance (#76).
 *
 * Per key rather than per pair, because resolution is per key: a municipality
 * that has moved only its senior age holds one row and inherits the other, and
 * a single boolean over the pair would have to lie about one of them.
 */
export type ResolvedClassificationThresholds = {
  readonly minorMaxAge: ResolvedThreshold;
  readonly seniorMinAge: ResolvedThreshold;
};

/**
 * §40's thresholds for the hostname-resolved tenant, with the layer each came
 * from (#76).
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
export async function resolveClassificationThresholds(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<ResolvedClassificationThresholds> {
  const rows = await listApplicableSettings(
    context,
    db,
    CLASSIFICATION_THRESHOLD_SETTINGS,
  );

  const environment = serverEnv();
  // The rows are folded by `@/modules/settings`, which knows the table's two
  // layers and nothing about what an age is: the schema below is §40's, and
  // the layer behind both rows — the environment — is named here because it is
  // §40's too (#98 generalized this; see `decideSetting`).
  const minor = decideSetting(rows, MINOR_MAX_AGE_SETTING, classificationThresholdValue);
  const senior = decideSetting(rows, SENIOR_MIN_AGE_SETTING, classificationThresholdValue);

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

  return {
    minorMaxAge: resolvedThreshold(minor.decided, environment.RESIDENT_MINOR_MAX_AGE),
    seniorMinAge: resolvedThreshold(senior.decided, environment.RESIDENT_SENIOR_MIN_AGE),
  };
}

/**
 * One key's answer: the row that decided it, or the last layer, which is
 * configuration rather than a row (§40, ADR-0020).
 */
function resolvedThreshold(
  decided: DecidedSetting<number> | null,
  fromEnvironment: number,
): ResolvedThreshold {
  return decided === null
    ? { value: fromEnvironment, source: "ENVIRONMENT" }
    : { value: decided.value, source: decided.layer };
}

/** The pair as the arithmetic wants it: two numbers, no provenance. */
export function classificationThresholds(
  resolved: ResolvedClassificationThresholds,
): ClassificationThresholds {
  return {
    minorMaxAge: resolved.minorMaxAge.value,
    seniorMinAge: resolved.seniorMinAge.value,
  };
}

/**
 * §40's thresholds for the hostname-resolved tenant, and today's date — the
 * basis a resident read is classified against.
 *
 * The provenance is dropped here on purpose: `classifyOnBasis` derives an age
 * group and has no use for which layer the number came from, and a basis
 * carrying it would invite a payload to publish it beside every resident. The
 * one surface that needs it is the settings page, which reads
 * `resolveClassificationThresholds` above.
 */
export async function resolveClassificationBasis(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<ResidentClassificationBasis> {
  const resolved = await resolveClassificationThresholds(context, db);

  return {
    thresholds: classificationThresholds(resolved),
    asOf: residentCalendarToday(),
  };
}
