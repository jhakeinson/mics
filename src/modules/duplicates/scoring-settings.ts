import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { requestLogger } from "@/lib/logging/server";
import {
  decideSetting,
  listApplicableSettings,
  type DecidedSetting,
  type TenantSettingSeed,
} from "@/modules/settings";

import {
  DEFAULT_DUPLICATE_SCORING,
  duplicateThresholdValue,
  duplicateWeightValue,
  nameSimilarityFloorValue,
  type DuplicateScoringConfiguration,
} from "./configuration";
import { DUPLICATE_SIGNALS, signalRecord, type DuplicateSignal } from "./contract";

/**
 * Where §42's threshold and weights come from for one municipality (PRD §41,
 * §42, §58; #92, #98).
 *
 * Three layers, most specific first, and the shape is §40's — see
 * `@/modules/residents/thresholds`, which this is deliberately a second
 * instance of rather than a second design:
 *
 * 1. **The municipality's own `system_settings` row.**
 *    `./scoring-administration.ts` is what writes it.
 * 2. **The platform default row** — the same key with a null
 *    `municipality_id`, which `pnpm db:seed` writes.
 * 3. **The numbers compiled in**, `DEFAULT_DUPLICATE_SCORING` in
 *    `./configuration.ts`, where each of them is argued.
 *
 * The compiled-in layer is last and is not dead code: it is what configures
 * detection before a database has been seeded, so an application with no rows
 * warns about duplicates by §42's defaults rather than failing — which is the
 * state every deployment starts in and the one every unit test runs in.
 *
 * **Each value answers for itself.** A municipality that has moved only its
 * cutoff keeps the platform's weights, and a municipality that has moved one
 * weight keeps the other ten. That is per *key* and not per set, because the
 * rows are per key: resolving them as a set would mean a single row making a
 * municipality inherit nothing, or a first save writing eleven values nobody
 * chose.
 *
 * **Nothing here is reached for by the scorer.** `./scoring.ts` takes a
 * `DuplicateScoringConfiguration` as an argument and reads no setting, which
 * is what keeps it pure and testable without a database
 * (CODING_STANDARDS 8.1) — and what makes this file a resolver *in front of*
 * it rather than an edit inside it. The caller resolves once and hands the
 * result down: one settings read serves a whole detection run, however many
 * candidates the query returns.
 */

/** §42's cutoff, as `system_settings` keys it. */
export const DUPLICATE_THRESHOLD_SETTING = "duplicate.score_threshold";

/** The name comparison's floor, likewise (ADR-0007). */
export const DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING = "duplicate.name_similarity_floor";

/**
 * One signal's weight, keyed by the signal itself.
 *
 * A key *per signal* rather than one row holding a map of eleven, because
 * resolution is per key and a map would be a set: a municipality that raised
 * the mobile number's weight would otherwise stop inheriting every later
 * change to the other ten. It also makes a weight a row an operator can read,
 * write and audit on its own.
 *
 * Lowercased, because `system_settings.key` is dotted snake_case throughout
 * (§58) while §42's signals are the domain's uppercase names — the mapping is
 * here, once, so no caller spells a key out.
 */
export function duplicateWeightSetting(signal: DuplicateSignal): string {
  return `duplicate.weight.${signal.toLowerCase()}`;
}

/**
 * Every key this module resolves, for the one query that reads them.
 *
 * Thirteen keys and one round trip: `listApplicableSettings` takes a set for
 * exactly this reason, and detection must not pay a query per candidate or per
 * signal.
 */
export const DUPLICATE_SCORING_SETTINGS: readonly string[] = [
  DUPLICATE_THRESHOLD_SETTING,
  DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING,
  ...DUPLICATE_SIGNALS.map(duplicateWeightSetting),
];

/**
 * Which of the three layers above answered for one key (#98).
 *
 * Published rather than kept internal, for the reason
 * `ClassificationThresholdSource` is: it is the difference between "this
 * municipality chose 45" and "45 is what it inherits", which is the whole of
 * what somebody deciding whether to tune a signal is looking at. The last
 * layer is named for what it is — the numbers compiled into the application —
 * rather than borrowing §40's `ENVIRONMENT`, which is a different thing: no
 * environment variable configures §42.
 */
export type DuplicateScoringSource = "MUNICIPALITY" | "PLATFORM" | "COMPILED_IN";

/**
 * One of §42's numbers, with the layer it came from.
 *
 * The value and its provenance and nothing else — §46's trail is where "when
 * did this change and who changed it" is answered.
 */
export type ResolvedDuplicateValue = {
  readonly value: number;
  readonly source: DuplicateScoringSource;
};

/**
 * §42's whole configuration for one municipality, each value with its own
 * provenance (#98).
 *
 * The same shape as `DuplicateScoringConfiguration` with a source beside every
 * number, rather than a flat list of thirteen: the scorer's shape is the one
 * the domain has, and a surface drawing this reads `weights[signal]` the same
 * way the scorer does.
 */
export type ResolvedDuplicateScoring = {
  readonly weights: Readonly<Record<DuplicateSignal, ResolvedDuplicateValue>>;
  readonly threshold: ResolvedDuplicateValue;
  readonly nameSimilarityFloor: ResolvedDuplicateValue;
};

/**
 * One key's answer: the row that decided it, or §42's compiled-in number.
 *
 * The last layer is named here and not in `decideSetting`, because it is this
 * feature's rather than the table's — §40's keys fall through to the
 * environment and these fall through to `./configuration.ts`.
 */
function resolvedValue(
  decided: DecidedSetting<number> | null,
  compiledIn: number,
): ResolvedDuplicateValue {
  return decided === null
    ? { value: compiledIn, source: "COMPILED_IN" }
    : { value: decided.value, source: decided.layer };
}

/**
 * §42's configuration for the hostname-resolved tenant, with the layer each
 * value came from (#98).
 *
 * **One query, and one call per detection run.** Every key is read together
 * rather than separately so a run cannot resolve them either side of an
 * administrator's write and score a candidate against a set of weights that
 * never existed — and so that a registration costs one settings read however
 * many candidates the trigram query returns.
 *
 * `db` is a parameter rather than reached for, like every other caller in this
 * module (CODING_STANDARDS 4.3). It belongs on the pooled client: it is a read
 * and opens no transaction, and a caller that resolves it *inside* the
 * registration's transaction would hold the resident code counter's write lock
 * over a query that has nothing to do with allocating a code.
 */
export async function resolveDuplicateScoring(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<ResolvedDuplicateScoring> {
  const rows = await listApplicableSettings(context, db, DUPLICATE_SCORING_SETTINGS);

  const threshold = decideSetting(rows, DUPLICATE_THRESHOLD_SETTING, duplicateThresholdValue);
  const floor = decideSetting(
    rows,
    DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING,
    nameSimilarityFloorValue,
  );
  const weights = DUPLICATE_SIGNALS.map(
    (signal) =>
      [signal, decideSetting(rows, duplicateWeightSetting(signal), duplicateWeightValue)] as const,
  );

  const rejected = [
    ...threshold.rejected,
    ...floor.rejected,
    ...weights.flatMap(([, resolved]) => resolved.rejected),
  ];

  if (rejected.length > 0) {
    // The operator's problem, not the clerk's: the registration is still
    // matched, under the layer behind the bad row (§85,
    // CODING_STANDARDS 7.1). The key is named and the value is not.
    const logger = await requestLogger();

    logger.warn("Ignored a duplicate scoring setting that is not a valid value", {
      settings: rejected,
    });
  }

  const decided = new Map(weights);

  return {
    weights: signalRecord((signal) =>
      resolvedValue(
        decided.get(signal)!.decided,
        DEFAULT_DUPLICATE_SCORING.weights[signal],
      ),
    ),
    threshold: resolvedValue(threshold.decided, DEFAULT_DUPLICATE_SCORING.threshold),
    nameSimilarityFloor: resolvedValue(
      floor.decided,
      DEFAULT_DUPLICATE_SCORING.nameSimilarityFloor,
    ),
  };
}

/**
 * The configuration as the scoring wants it: thirteen numbers, no provenance.
 *
 * The provenance is dropped here on purpose, exactly as
 * `classificationThresholds` drops §40's: `scoreDuplicate` derives a score and
 * has no use for which layer a weight came from, and a configuration carrying
 * it would invite a candidate payload to publish a municipality's tuning
 * beside every warning. The one surface that needs it is the settings route,
 * which reads `resolveDuplicateScoring` above.
 */
export function duplicateScoringConfiguration(
  resolved: ResolvedDuplicateScoring,
): DuplicateScoringConfiguration {
  return {
    weights: signalRecord((signal) => resolved.weights[signal].value),
    threshold: resolved.threshold.value,
    nameSimilarityFloor: resolved.nameSimilarityFloor.value,
  };
}

/**
 * §42's configuration as `system_settings` rows: a key, a value and §58's
 * human note, for every key this module resolves.
 *
 * One function for two callers that must not disagree. `pnpm db:seed` writes
 * these with a null `municipality_id` as the platform defaults, and
 * `./scoring-administration.ts` hands the same shape to `lockTenantSettings`
 * to create a municipality's own rows at the values already in effect. A key
 * spelled in one place and not the other would be a setting the write moves
 * and the read never finds.
 *
 * The descriptions are the argument's address rather than the argument: every
 * number's reasoning is in `./configuration.ts`, and a paragraph copied into a
 * `jsonb` row's note would be the copy that goes stale.
 */
export function duplicateScoringSeeds(
  configuration: DuplicateScoringConfiguration,
): readonly (TenantSettingSeed & { readonly description: string })[] {
  return [
    {
      key: DUPLICATE_THRESHOLD_SETTING,
      value: configuration.threshold,
      description: "The score at or above which a pair is a possible duplicate (PRD §42).",
    },
    {
      key: DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING,
      value: configuration.nameSimilarityFloor,
      description:
        "How similar two normalized names must be for the name signal to fire (PRD §42, ADR-0007).",
    },
    ...DUPLICATE_SIGNALS.map((signal) => ({
      key: duplicateWeightSetting(signal),
      value: configuration.weights[signal],
      description: `What §42's ${signal} signal is worth when it fires.`,
    })),
  ];
}
