import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { writeAuditLog } from "@/modules/audit";

import { auditableEditDiff } from "./auditable";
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
 * `null` for all three of §79's cases at once, because `lockResident`
 * carries `findResident`'s predicate and does not separate them — see that
 * function. The caller turns it into §85's `NOT_FOUND`.
 *
 * A `ScopedRequestContext` and not the `BarangayScopedRequestContext` a
 * registration takes: an edit is told which record by its id, so the scope is
 * a predicate over rows rather than a barangay to write, and `actorScoped`
 * makes it §78's reading. The argument is
 * `src/app/api/residents/authorize.ts`'s, at the boundary that applies it.
 *
 * The lock is taken first and everything after it runs while it is held. That
 * is what makes the read-merge-write below safe: `normalized_name` is derived
 * from four columns, so the patch has to be merged over values that cannot
 * change underneath it (see `lockResident`).
 *
 * The diff is `auditableEditDiff`'s: the two full projections compared, plus
 * the contact number named without its value. Comparing projections rather
 * than reading the patch is what makes `changed_fields` honest — a field
 * resent with its current value is not a change, and a cleared optional
 * detail is. A diff of `null` still writes the row, because that an actor
 * invoked the mutation is itself the auditable fact
 * (`@/modules/audit`'s writer).
 *
 * **An archived record is refused rather than corrected** (§47; #97). The lock
 * reaches one now — the record's own page became readable, which is what #97
 * opened — so the refusal is here, where the lifecycle question belongs, rather
 * than hidden in a predicate that would answer it as "no such resident".
 * `CONFLICT` and not `NOT_FOUND`: this caller can read the record, so its state
 * is not something a refusal discloses, and "restore it first" is an answer
 * they can act on. The screen matches it by offering no edit surface for an
 * archived record, and the route refuses independently of the screen
 * (CODING_STANDARDS 1.6).
 *
 * **A merged record is refused as well, and §47's check does not catch it**
 * (§44, §53; ADR-0006; #96). It is not soft-deleted — §44's merge keeps the
 * absorbed row whole — so `archived` is null for it and `updateResident`'s own
 * `deleted_at is null` would let the statement through. An edit would then
 * silently correct a record the registry has consolidated into another, under
 * a name a merge already resolved, and the correction would be invisible in
 * every list. The record the caller means is the survivor, which
 * `GET /api/residents/<id>` already answers with, so `CONFLICT` rather than
 * `NOT_FOUND`: they can read this row, and "correct the surviving record
 * instead" is an answer they can act on.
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

    if (current.archived !== null) {
      throw new AppError("CONFLICT", {
        detail: "An archived resident's record cannot be edited",
        logFields: { residentId: id },
      });
    }

    if (current.mergedIntoId !== null) {
      throw new AppError("CONFLICT", {
        detail: "A merged resident's record cannot be edited",
        logFields: { residentId: id, mergedIntoId: current.mergedIntoId },
      });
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
      diff: auditableEditDiff(current, updated),
    });

    return updated;
  });
}
