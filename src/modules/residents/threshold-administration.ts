import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";
import { lockTenantSettings, updateTenantSetting } from "@/modules/settings";

import type {
  ClassificationThresholds,
  UpdateClassificationThresholdsInput,
} from "./classification";
import {
  classificationThresholds,
  resolveClassificationThresholds,
  MINOR_MAX_AGE_SETTING,
  SENIOR_MIN_AGE_SETTING,
  type ResolvedClassificationThresholds,
} from "./thresholds";

/**
 * A municipal administrator setting their own municipality's classification
 * thresholds (PRD §40, §21.3, §46; #76).
 *
 * The write half of `./thresholds.ts`, which is the read. It is here rather
 * than in `@/modules/settings` for the reason that module gives for
 * interpreting no key: what a threshold *is* — a whole number of years, and a
 * pair that does not overlap — belongs to §40, so it is declared once, beside
 * the code that classifies against it (`./classification.ts`). The settings
 * module supplies the tenant predicate and the write lock, which are
 * properties of the table and of no key.
 *
 * **The tenant is the hostname-resolved one and there is no parameter that
 * could name another.** Not in this function's signature, not in the contract
 * it parses, not in the route's path. An administrator who sends a
 * `municipalityId` is not refused by name — zod strips what the schema does
 * not name, and they are served their own municipality, exactly as branding
 * and delegated flag configuration serve theirs (§14, §80,
 * CODING_STANDARDS 1.1).
 *
 * The row change and its audit row commit or roll back together (§84,
 * CODING_STANDARDS 4.2). ADR-0020 is why that matters more here than the size
 * of the change suggests: nothing about the classification is stored, so the
 * *only* record that a municipality's every Senior citizen changed definition
 * on a Tuesday is this audit row.
 */

/** §46's entity type, in the domain's vocabulary (CODING_STANDARDS 9.3). */
export const CLASSIFICATION_THRESHOLDS_ENTITY_TYPE = "classification_thresholds";

/** §37's naming, for the one event this module writes. */
export const CLASSIFICATION_THRESHOLDS_UPDATED = "classification_thresholds.updated";

/**
 * What one write answers with: the pair now in effect, and where each value
 * came from.
 *
 * Re-resolved rather than echoed back from the input, so the answer is a read
 * of the rows this transaction wrote rather than a restatement of the request
 * — and its `source` is `MUNICIPALITY` for both, which is the visible
 * difference a first save makes.
 */
export type ClassificationThresholdWrite = {
  readonly thresholds: ResolvedClassificationThresholds;
  /** What §40 read before the change, as the audit row records it. */
  readonly previous: ClassificationThresholds;
};

/**
 * Sets both of §40's thresholds for the caller's own municipality, and records
 * the change (§40, §46, §84).
 *
 * Both keys, always. The contract refuses a request naming one of them
 * (ADR-0021), so this cannot be reached with half a pair, and the two rows
 * move inside one transaction — a page that resolved them either side of a
 * partial write would classify a resident against a threshold pair that never
 * existed.
 *
 * The values arrive already validated: each is a whole number of years within
 * the oldest recordable resident's age, and the pair does not overlap
 * (`updateClassificationThresholdsInput`, parsed at the route boundary,
 * CODING_STANDARDS 2.4). Nothing here re-checks them, and nothing unvalidated
 * can reach the rows this writes.
 */
export async function updateClassificationThresholds(
  context: TenantRequestContext,
  db: SchemaDatabase,
  input: UpdateClassificationThresholdsInput,
): Promise<ClassificationThresholdWrite> {
  return db.transaction(async (tx) => {
    // Inside the transaction and before the rows are taken: the "before" the
    // audit row claims has to be what this change was applied to.
    const before = await resolveClassificationThresholds(context, tx);
    const previous = classificationThresholds(before);

    // Seeded at the values already in effect, so creating the tenant's rows
    // asserts no policy nobody chose — see `lockTenantSettings`, and ADR-0021
    // for why the audit row is a diff of the *resolved* pair rather than of
    // the rows.
    await lockTenantSettings(context, tx, [
      {
        key: MINOR_MAX_AGE_SETTING,
        value: previous.minorMaxAge,
        description: "Oldest age still classified as a minor (PRD §40).",
      },
      {
        key: SENIOR_MIN_AGE_SETTING,
        value: previous.seniorMinAge,
        description: "Youngest age classified as a senior citizen (PRD §40).",
      },
    ]);

    await updateTenantSetting(context, tx, MINOR_MAX_AGE_SETTING, input.minorMaxAge);
    await updateTenantSetting(context, tx, SENIOR_MIN_AGE_SETTING, input.seniorMinAge);

    // The context goes to the writer as it stands: `AuditRequestContext` is a
    // `Pick` of the real one (ADR-0002), so a tenant request already is one.
    //
    // `entityId` is null, and it is one of §46's legitimate nulls: the change
    // is to the municipality's policy rather than to a row a reader could go
    // and look at, and naming one of the two `system_settings` ids would claim
    // the event was about that one. The tenant is on the row already.
    await writeAuditLog(context, tx, {
      entityType: CLASSIFICATION_THRESHOLDS_ENTITY_TYPE,
      entityId: null,
      action: CLASSIFICATION_THRESHOLDS_UPDATED,
      // Both numbers, before and after, over the *resolved* pair: before the
      // first save the municipality holds no rows, and a diff against nothing
      // would record a change from null to 21 — true about the table and
      // useless about the policy (ADR-0021). `buildAuditDiff` drops a value
      // that did not move, so re-submitting an unchanged form records the
      // event with no field change (§46).
      diff: buildAuditDiff(previous, {
        minorMaxAge: input.minorMaxAge,
        seniorMinAge: input.seniorMinAge,
      }),
    });

    // Re-read inside the transaction, so the answer is the rows as written
    // rather than the request repeated back.
    return { thresholds: await resolveClassificationThresholds(context, tx), previous };
  });
}
