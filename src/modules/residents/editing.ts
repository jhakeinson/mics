import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import { auditableResident } from "./auditable";
import type { UpdateResidentInput } from "./contract";
import { RESIDENT_ENTITY_TYPE } from "./registration";
import { lockResident, updateResident, type ResidentRecord } from "./repository";

/**
 * Correcting a resident's record, as the one transaction it has to be (PRD
 * §39, §46, §84; CODING_STANDARDS 4.2, 4.3; #74).
 *
 * Four statements and no partial outcome: the lock on the row, the update, the
 * read-back, and §46's audit entry. A change with nobody attributable is the
 * same data-integrity failure a resident with no creation row is — worse, in
 * fact, because a correction is the event an auditor is most often asked to
 * explain — so the update and its trail commit or roll back together, through
 * the `transactionalDb()` the route hands in. The default driver cannot open a
 * transaction at all (4.3).
 *
 * §45's duplicate detection is not here for the reason it is not in
 * `./registration.ts`: it is Phase 7's (#7's out-of-scope list). What this
 * phase does is keep the columns detection will read correct through an edit,
 * which is `updateResident`'s renormalization.
 */

/** §37's event name for the write below, beside `resident.created`. */
export const RESIDENT_UPDATED = "resident.updated";

/**
 * Applies a patch to one of the tenant's residents, and records what moved
 * (§39, §46).
 *
 * `null` for an id that names nothing, for one that names another
 * municipality's resident, and for one that names a resident of a barangay
 * this actor's scope does not reach — indistinguishably, because
 * `lockResident` carries the same predicate the read does and does not
 * separate them. The caller reports all three as §85's `NOT_FOUND`, which is
 * §79's whole requirement: a refusal must not confirm that the record exists
 * somewhere the caller cannot see (§15, CODING_STANDARDS 7.2).
 *
 * The context is a `ScopedRequestContext` and not the
 * `BarangayScopedRequestContext` a registration takes, and the difference is
 * the point rather than a relaxation. A registration has to be *told* which
 * barangay to file into and the only honest source is the actor's own scope,
 * so a municipality-wide actor names none and is refused. An edit is told
 * which record by its id, and the barangay is the record's already — so the
 * scope is a predicate here rather than a value, and `actorScoped` turns it
 * into exactly §78's reading: a barangay employee reaches their own barangay's
 * residents and nobody else's, a municipal administrator reaches the tenant's.
 * A municipal *employee* never arrives, because they hold no
 * `org:resident:update` (§21.3) and the route refuses them before this.
 *
 * The lock is taken first and everything after it runs while it is held. That
 * is what makes the read-merge-write below safe: `normalized_name` is derived
 * from four columns, so the patch has to be merged over values that cannot
 * change underneath it (see `lockResident`).
 *
 * The diff is built between the two full projections rather than from the
 * patch, and that is what makes `changed_fields` honest. A patch that resends
 * a field's current value changes nothing, so the field is absent from all
 * three of §46's columns; a patch that clears an optional detail shows `null`
 * as its new value, which is a change and reads as one. `buildAuditDiff`
 * returning `null` — an edit that moved nothing an auditor can see — still
 * writes the row, because that an actor invoked the mutation is itself the
 * auditable fact (`@/modules/audit`'s writer says so, and this is the surface
 * that relies on it: an edit to the mobile number alone is exactly that case,
 * by §73's design).
 */
export async function editResident(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
  patch: UpdateResidentInput,
): Promise<ResidentRecord | null> {
  return db.transaction(async (tx) => {
    const current = await lockResident(context, tx, id);

    if (current === null) {
      return null;
    }

    const updated = await updateResident(context, tx, current, patch);

    await writeAuditLog(context, tx, {
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: updated.id,
      // The event happened *to* a resident, so §46's barangay scope is the
      // record's own — which for a municipality-wide actor is not the actor's
      // at all, and is the reason this is read off the record rather than off
      // the context.
      barangayId: updated.barangayId,
      action: RESIDENT_UPDATED,
      diff: buildAuditDiff(auditableResident(current), auditableResident(updated)),
    });

    return updated;
  });
}
