import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";
import { lockTenantSettings, updateTenantSetting } from "@/modules/settings";

import type { DuplicateScoringConfiguration, DuplicateScoringInput } from "./configuration";
import { DUPLICATE_SIGNALS } from "./contract";
import {
  duplicateScoringConfiguration,
  duplicateScoringSeeds,
  resolveDuplicateScoring,
  type ResolvedDuplicateScoring,
} from "./scoring-settings";

/**
 * A municipal administrator tuning their own municipality's duplicate
 * detection (PRD §21.3, §42, §46; #98).
 *
 * The write half of `./scoring-settings.ts`, which is the read — the shape
 * `@/modules/residents/threshold-administration` has for §40, and here for the
 * same reasons. It is in the duplicates module rather than in
 * `@/modules/settings` because what a *weight* is — a whole number of points,
 * and a set whose cutoff is reachable — belongs to §42 and is declared beside
 * the code that scores with it (`./configuration.ts`). The settings module
 * supplies the tenant predicate and the write lock, which are properties of
 * the table and of no key.
 *
 * **The tenant is the hostname-resolved one and there is no parameter that
 * could name another.** Not in this function's signature, not in the contract
 * it parses, not in the route's path. An administrator who sends a
 * `municipalityId` is not refused by name — zod strips what the schema does
 * not name, and they are served their own municipality (§14,
 * CODING_STANDARDS 1.1).
 *
 * The thirteen rows and their audit row commit or roll back together (§84,
 * CODING_STANDARDS 4.2), and that matters more here than the size of the
 * change suggests: a score is stored on `duplicate_candidates` but the
 * *configuration* that produced it is not, so this audit row is the only
 * record that the municipality's every later warning was decided by different
 * numbers from last week's.
 */

/** §46's entity type, in the domain's vocabulary (CODING_STANDARDS 9.3). */
export const DUPLICATE_SCORING_ENTITY_TYPE = "duplicate_scoring";

/** §37's naming, for the one event this module writes. */
export const DUPLICATE_SCORING_UPDATED = "duplicate_scoring.updated";

/**
 * What one write answers with: the configuration now in effect, and where each
 * value came from.
 *
 * Re-resolved rather than echoed back from the input, so the answer is a read
 * of the rows this transaction wrote rather than a restatement of the request
 * — and every `source` on it is `MUNICIPALITY`, which is the visible
 * difference a first save makes.
 */
export type DuplicateScoringWrite = {
  readonly scoring: ResolvedDuplicateScoring;
  /** What detection read before the change, as the audit row records it. */
  readonly previous: DuplicateScoringConfiguration;
};

/**
 * §46's diff over §42's configuration: one field per tunable number.
 *
 * Flat and per signal rather than a nested `weights` object, because
 * `changed_fields` is what an auditor reads — "the mobile number's weight
 * moved" is the fact, and a single `weights` entry would report that the
 * configuration changed and leave them to diff two objects by eye.
 *
 * The signals keep their §42 names rather than their `system_settings` keys:
 * the diff is of the *policy* the municipality changed, not of the rows it
 * happens to be stored in (ADR-0021's reading, applied here).
 */
function auditableScoring(
  configuration: DuplicateScoringConfiguration,
): Record<string, number> {
  return {
    threshold: configuration.threshold,
    nameSimilarityFloor: configuration.nameSimilarityFloor,
    ...Object.fromEntries(
      DUPLICATE_SIGNALS.map((signal) => [
        `weight.${signal}`,
        configuration.weights[signal],
      ]),
    ),
  };
}

/**
 * Sets §42's threshold and every weight for the caller's own municipality, and
 * records the change (§42, §46, §84).
 *
 * Every key, always. The contract refuses a request naming a subset
 * (`duplicateScoringInput`), so this cannot be reached with half a
 * configuration, and the rows move inside one transaction — a detection run
 * that resolved them either side of a partial write would score a candidate
 * against a set of weights that never existed.
 *
 * The values arrive already validated: each weight is a whole number within
 * `MAX_DUPLICATE_WEIGHT`, the floor is a similarity the retrieval query would
 * have fetched, and the cutoff is reachable from the weights being written
 * (parsed and checked at the route boundary, CODING_STANDARDS 2.4). Nothing
 * here re-checks them, and nothing unvalidated can reach the rows this writes.
 */
export async function updateDuplicateScoring(
  context: TenantRequestContext,
  db: SchemaDatabase,
  input: DuplicateScoringInput,
): Promise<DuplicateScoringWrite> {
  const after: DuplicateScoringConfiguration = {
    weights: input.weights,
    threshold: input.threshold,
    nameSimilarityFloor: input.nameSimilarityFloor,
  };

  return db.transaction(async (tx) => {
    // Inside the transaction and before the rows are taken: the "before" the
    // audit row claims has to be what this change was applied to.
    const previous = duplicateScoringConfiguration(await resolveDuplicateScoring(context, tx));

    // Seeded at the values already in effect, so creating the tenant's rows
    // asserts no tuning nobody chose — see `lockTenantSettings`, and note that
    // the seeds are built by the same function `pnpm db:seed` builds the
    // platform rows with, so a key cannot be written under one spelling and
    // read under another.
    await lockTenantSettings(context, tx, duplicateScoringSeeds(previous));

    for (const seed of duplicateScoringSeeds(after)) {
      await updateTenantSetting(context, tx, seed.key, seed.value);
    }

    // The context goes to the writer as it stands: `AuditRequestContext` is a
    // `Pick` of the real one (ADR-0002), so a tenant request already is one.
    //
    // `entityId` is null, and it is one of §46's legitimate nulls: the change
    // is to the municipality's tuning rather than to a row a reader could go
    // and look at, and naming one of thirteen `system_settings` ids would
    // claim the event was about that one. The tenant is on the row already.
    await writeAuditLog(context, tx, {
      entityType: DUPLICATE_SCORING_ENTITY_TYPE,
      entityId: null,
      action: DUPLICATE_SCORING_UPDATED,
      // Over the *resolved* configuration rather than over the rows: before
      // the first save the municipality holds none, and a diff against nothing
      // would record thirteen changes from null — true about the table and
      // useless about the tuning. `buildAuditDiff` drops a value that did not
      // move, so re-submitting an unchanged form records the event with no
      // field change (§46), and moving one weight names one field.
      diff: buildAuditDiff(auditableScoring(previous), auditableScoring(after)),
    });

    // Re-read inside the transaction, so the answer is the rows as written
    // rather than the request repeated back.
    return { scoring: await resolveDuplicateScoring(context, tx), previous };
  });
}
