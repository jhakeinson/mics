import type { SchemaDatabase } from "@/db/client";
import type { BarangayScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import { auditableResident } from "./auditable";
import type { RegisterResidentInput } from "./contract";
import { allocateResidentCode, insertResident, type ResidentRecord } from "./repository";

/**
 * §45's creation workflow, as the one transaction it has to be (PRD §84,
 * CODING_STANDARDS 4.2, 4.3).
 *
 * Three writes and no partial outcome: the code the municipality's counter
 * hands out, the resident row that takes it, and §46's audit entry. A resident
 * that exists with nobody attributable is a data-integrity failure, and a code
 * spent by a registration that did not happen is a gap in a sequence people
 * read aloud — so all three commit or none of them do, through the
 * `transactionalDb()` the route hands in. The default driver cannot open a
 * transaction at all (4.3).
 *
 * §45 also lists duplicate detection between validation and creation. That is
 * Phase 7's (#7's out-of-scope list), and this phase writes the normalized
 * columns detection will read without performing any matching — which is why
 * there is nothing here between the insert and the audit row.
 *
 * Nothing reaches another system, so unlike ADR-0005's municipality
 * provisioning there is no intermediate state to survive half a failure. This
 * is MICS-only, and therefore simply atomic.
 */

/** §46's entity type, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
export const RESIDENT_ENTITY_TYPE = "resident";

/** §37's event name for the write below. */
export const RESIDENT_REGISTERED = "resident.created";

/**
 * Registers a resident in the actor's own barangay, and records it (§45,
 * §46).
 *
 * The context is a `BarangayScopedRequestContext`, so the barangay the record
 * is filed in is the actor's own and cannot be anything else — a
 * municipality-wide actor was refused at the route boundary, because a write
 * that had to be told which barangay would mean a barangay id in the request
 * (§14, §22.1, CODING_STANDARDS 1.1).
 *
 * The diff is built against `null`, which `buildAuditDiff` reads as a create:
 * the audit row names every detail supplied rather than a change from values
 * that never existed.
 *
 * The code is allocated first, inside the transaction, under the counter row's
 * write lock. Everything after it — the insert, the audit write — runs while
 * that lock is held, which is what serialises two concurrent registrations in
 * one municipality onto two consecutive codes, and what returns the number if
 * either of them fails.
 */
export async function registerResident(
  context: BarangayScopedRequestContext,
  db: SchemaDatabase,
  input: RegisterResidentInput,
): Promise<ResidentRecord> {
  return db.transaction(async (tx) => {
    const residentCode = await allocateResidentCode(context, tx);
    const created = await insertResident(context, tx, input, residentCode);

    await writeAuditLog(context, tx, {
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: created.id,
      // The event happened *to* a resident, so §46's barangay scope is the
      // record's own barangay — which here is also the actor's, and will not
      // be once Phase 7 lets a municipal administrator archive across them.
      barangayId: created.barangayId,
      action: RESIDENT_REGISTERED,
      diff: buildAuditDiff(null, auditableResident(created)),
    });

    return created;
  });
}
