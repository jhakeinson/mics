import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import type { ArchiveResidentInput } from "./contract";
import { RESIDENT_ENTITY_TYPE } from "./registration";
import {
  lockResident,
  markResidentArchived,
  markResidentRestored,
  type ResidentRecord,
} from "./repository";

/**
 * §47's soft delete and its reversal, as the two transactions they have to be
 * (PRD §47, §46, §84; CODING_STANDARDS 4.2, 4.3, 4.5; #97).
 *
 * Nothing here deletes anything. An archive sets the four columns §47 names —
 * `deleted_at`, `deleted_by`, `deletion_reason` and the status — and a restore
 * clears the three of them that say *removed*; the row, its resident code and
 * every audit entry ever written against it survive both (CODING_STANDARDS
 * 4.5, 4.6).
 *
 * **Both are distinct actions on distinct permissions, not edits that happen
 * to move a column.** `org:resident:archive` and `org:resident:restore` are
 * §21.3's own keys, a barangay employee holds neither, and the route
 * boundary is where each is required (`src/app/api/residents/authorize.ts`).
 * `editResident` cannot reach either state and no patch has a key for one, so
 * there is no second road to a record leaving circulation (`updateResidentInput`).
 *
 * Each is the row's lock, the write and §46's audit entry, in one transaction
 * through the `transactionalDb()` the route hands in — the default driver
 * cannot open one at all (4.3). An archive with nothing in the trail to say
 * who removed a resident and why is the failure §47 exists to prevent, so
 * neither half commits without the other.
 *
 * The lock is what makes the *refusals* honest as well as the writes. Two
 * administrators archiving the same record at once produce one archive and one
 * `CONFLICT`, rather than two audit rows claiming the same transition — the
 * second reads the record's state after the first committed, because it waited
 * for it.
 */

/** §37's event names for the two writes this file makes, beside
 * `resident.created` and `resident.updated`. */
export const RESIDENT_ARCHIVED = "resident.archived";
export const RESIDENT_RESTORED = "resident.restored";

/**
 * Archives one of the tenant's residents, with the reason on the record and in
 * the trail (§47, §46).
 *
 * `null` for all three of §79's cases at once, because `lockResident` carries
 * `findResident`'s predicate and does not separate them — an id that names
 * nothing, one in another municipality, and one in a barangay this actor's
 * scope does not reach. The caller reports the lot as §85's `NOT_FOUND`
 * (CODING_STANDARDS 7.2).
 *
 * A record that is **already archived** is refused rather than archived again.
 * The second archive would overwrite the first reason and the first archiver
 * with a later actor's, which is the one thing a soft delete's trail must not
 * do, and it would append an audit row for a transition that did not happen
 * (§46). `CONFLICT` and not `NOT_FOUND`: the caller is looking at the record —
 * this read is the one their own page was rendered from — so nothing is
 * disclosed by saying what state it is in.
 *
 * A `ScopedRequestContext` and not the `BarangayScopedRequestContext` a
 * registration takes, for `editResident`'s reason: an archive is told which
 * record by its id, so the scope is a predicate over rows rather than a
 * barangay to write into, and `actorScoped` makes it §78's reading — a
 * barangay administrator archives their own barangay's records, a municipal
 * administrator the tenant's.
 *
 * **A merged record is refused as well** (§44, §53; ADR-0006; #96). It is not
 * soft-deleted, so the check above does not see it, and archiving one is not
 * merely pointless: `residents_merged_into_id_status` holds the pointer and
 * the status together, so the write would violate a constraint and report
 * §85's `INTERNAL_ERROR` for a request whose real answer is "this record has
 * already left the register". §47 removes a record from circulation and §44
 * has already removed this one; there is nothing left for an archive to do,
 * and the record it was about is the survivor.
 *
 * The diff names the transition and carries the reason. The reason is the
 * point of the entry rather than an incidental field: §46's reader is the
 * person asked months later why a resident left the register, and an audit row
 * that recorded only `ACTIVE → ARCHIVED` would answer everything except that.
 */
export async function archiveResident(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
  { reason }: ArchiveResidentInput,
): Promise<ResidentRecord | null> {
  return db.transaction(async (tx) => {
    const current = await lockResident(context, tx, id);

    if (current === null) {
      return null;
    }

    if (current.archived !== null) {
      throw new AppError("CONFLICT", {
        detail: "That resident's record is already archived",
        logFields: { residentId: id },
      });
    }

    if (current.mergedIntoId !== null) {
      throw new AppError("CONFLICT", {
        detail: "A merged resident's record cannot be archived",
        logFields: { residentId: id, mergedIntoId: current.mergedIntoId },
      });
    }

    const archived = await markResidentArchived(context, tx, current, reason);

    await writeAuditLog(context, tx, {
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: archived.id,
      // The event happened *to* a resident, so §46's barangay scope is the
      // record's own — which for a municipality-wide actor is not the actor's
      // at all, and is the reason this is read off the record rather than off
      // the context.
      barangayId: archived.barangayId,
      action: RESIDENT_ARCHIVED,
      diff: buildAuditDiff(
        { status: current.status, deletionReason: null },
        { status: archived.status, deletionReason: reason },
      ),
    });

    return archived;
  });
}

/**
 * Returns an archived record to the register (§47, §46).
 *
 * `null` for §79's three cases, as the archive above.
 *
 * A **merged** record needs no arm of its own here and gets the refusal above:
 * it is not soft-deleted, so it is "not archived" and that is exactly what it
 * is told (#96). Restoring one is not a thing to offer either — a merge is
 * undone by registering the person again, not by putting back half of a
 * consolidation whose survivor now holds the chosen values.
 *
 * A record that is **not archived** is refused rather than silently doing
 * nothing. Answering `200` would report a restoration that did not happen, and
 * it would write an audit row saying a record came back from a state it was
 * never in — which is exactly what §46's diff is meant to rule out. It is the
 * same `CONFLICT` the double archive gets, and for the same reason it may say
 * so out loud.
 *
 * There is no reason on a restore and no field for one. An archive removes a
 * record from circulation and has to explain itself; putting it back is the
 * correction of that, and the entry below already carries who, when, and the
 * reason that is being undone.
 *
 * The diff is the transition **plus the reason that no longer applies**, as
 * the previous value. That is what keeps the trail readable as a pair: the
 * archive's row says why it went, this one says the same sentence is no longer
 * the record's condition, and an auditor reading the two in order never has to
 * join them on anything.
 */
export async function restoreResident(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<ResidentRecord | null> {
  return db.transaction(async (tx) => {
    const current = await lockResident(context, tx, id);

    if (current === null) {
      return null;
    }

    if (current.archived === null) {
      throw new AppError("CONFLICT", {
        detail: "That resident's record is not archived",
        logFields: { residentId: id, status: current.status },
      });
    }

    const restored = await markResidentRestored(context, tx, current);

    await writeAuditLog(context, tx, {
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: restored.id,
      barangayId: restored.barangayId,
      action: RESIDENT_RESTORED,
      diff: buildAuditDiff(
        { status: current.status, deletionReason: current.archived.reason },
        { status: restored.status, deletionReason: null },
      ),
    });

    return restored;
  });
}
