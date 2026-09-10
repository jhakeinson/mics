import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import {
  buildAuditDiff,
  writeAuditLog,
  type AuditRecord,
} from "@/modules/audit";

import type { CreateBarangayInput, UpdateBarangayInput } from "./contract";
import {
  applyBarangayPatch,
  insertBarangay,
  lockBarangay,
  markBarangayStatus,
  type BarangayRecord,
  type BarangayStatus,
} from "./repository";

/**
 * The three things a municipal administrator does to their municipality's
 * barangays (PRD §55, §21.3): add one, correct its details, and stop or resume
 * its acceptance of new records.
 *
 * Each is one transaction holding the mutation and its audit row (§84,
 * CODING_STANDARDS 4.2, 5.3), through the `transactionalDb()` the route hands
 * in — the default driver cannot open a transaction at all (4.3). A barangay
 * that appeared, was renamed, or stopped accepting records with nobody
 * attributable is exactly the change nobody notices happening, and Phase 6's
 * residents are attributed to these rows.
 *
 * None of the three reaches another system and none of them cascades. That is
 * the difference from ADR-0005's municipality provisioning, which spans two
 * systems and needs an intermediate state to survive one of them failing: these
 * are MICS-only, so they are simply atomic.
 */

/** §46's entity type, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
export const BARANGAY_ENTITY_TYPE = "barangay";

/**
 * §37's event names for the writes this file makes.
 *
 * Deactivation and reactivation are named events rather than one
 * `barangay.updated` carrying a status diff: "which units stopped accepting
 * records, and when" is a question the trail is asked directly — a resident who
 * could not be registered somewhere is answered by it — and greppability is the
 * whole reason §37 names events at all.
 */
export const BARANGAY_CREATED = "barangay.created";
export const BARANGAY_UPDATED = "barangay.updated";
export const BARANGAY_DEACTIVATED = "barangay.deactivated";
export const BARANGAY_REACTIVATED = "barangay.reactivated";

/** Which event a move to each state is (§37). Total, so a third state is a compile error. */
const STATUS_EVENTS: Readonly<Record<BarangayStatus, string>> = {
  ACTIVE: BARANGAY_REACTIVATED,
  INACTIVE: BARANGAY_DEACTIVATED,
};

/**
 * The columns §46 records a barangay's history over: the details an
 * administrator edits, and nothing else.
 *
 * The row's other columns are absent deliberately. `updated_at` is bumped by
 * every edit and is not anyone's change, `municipality_id` is the tenant and
 * cannot move, and `id` is not an edit either — a diff naming them would bury
 * the field that actually changed.
 */
function auditableValues(record: BarangayRecord): AuditRecord {
  return {
    name: record.name,
    psgcCode: record.psgcCode,
    status: record.status,
    address: record.address,
    contactInformation: record.contactInformation,
  };
}

/**
 * Adds a barangay to the caller's own municipality, and records it (§55, §46).
 *
 * The diff is built against `null`, which is what `buildAuditDiff` reads as a
 * create: the audit row names every detail supplied rather than a change from
 * values that never existed.
 *
 * A duplicate name is refused by the table's own constraint, inside this
 * transaction, and reaches the caller as a field-level validation answer
 * (§60, §85) — so nothing is written and no audit row claims a barangay that
 * does not exist.
 */
export async function createBarangay(
  context: TenantRequestContext,
  db: SchemaDatabase,
  input: CreateBarangayInput,
): Promise<BarangayRecord> {
  return db.transaction(async (tx) => {
    const created = await insertBarangay(context, tx, input);

    await writeAuditLog(context, tx, {
      entityType: BARANGAY_ENTITY_TYPE,
      entityId: created.id,
      // The event happened *to* a barangay, so §46's barangay scope is the
      // row's own id — not the actor's, who is municipality-wide by definition
      // here (`requireMunicipalityWideScope` at the route).
      barangayId: created.id,
      action: BARANGAY_CREATED,
      diff: buildAuditDiff(null, auditableValues(created)),
    });

    return created;
  });
}

/**
 * Applies §55's editable details and audits exactly what moved.
 *
 * The diff is built from the *patch* rather than from the updated row, for the
 * reason the municipality's edit gives: `previous_values`, `new_values` and
 * `changed_fields` are meant to name the fields the administrator changed
 * (§46), and `buildAuditDiff` then drops the keys that were sent but were
 * already equal — so re-submitting an unchanged form records no field change.
 *
 * An `INACTIVE` barangay may still be edited, unlike an archived municipality.
 * Correcting the spelling of a unit that was merged away is exactly the tidying
 * an administrator does afterwards, and the deactivation is about new records
 * rather than about the row being frozen.
 */
export async function updateBarangay(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  patch: UpdateBarangayInput,
): Promise<BarangayRecord> {
  return db.transaction(async (tx) => {
    const previous = await requireBarangay(context, tx, id);
    const updated = await applyBarangayPatch(context, tx, id, patch);

    if (updated === null) {
      // The lock is held, so this cannot happen; reporting it as anything but
      // "not there" would be a claim about a row we no longer have.
      throw missingBarangay(id);
    }

    await writeAuditLog(context, tx, {
      entityType: BARANGAY_ENTITY_TYPE,
      entityId: updated.id,
      barangayId: updated.id,
      action: BARANGAY_UPDATED,
      diff: buildAuditDiff(auditableValues(previous), patch),
    });

    return updated;
  });
}

/**
 * Stops — or resumes — a barangay's acceptance of new records (§55, §47).
 *
 * The row stays, every record attributed to it stays, and the move is
 * reversible in both directions: nothing here deletes and nothing here
 * cascades (CODING_STANDARDS 4.5).
 *
 * A request for the state the row is already in is refused rather than answered
 * with an unchanged row. Appending an audit row for a change that did not
 * happen is exactly what §46's diff is meant to rule out, and the state is read
 * under the row's write lock — so two administrators deactivating at once
 * produce one deactivation and one refusal rather than two entries saying the
 * same thing.
 */
export async function setBarangayActivation(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  status: BarangayStatus,
): Promise<BarangayRecord> {
  return db.transaction(async (tx) => {
    const previous = await requireBarangay(context, tx, id);

    if (previous.status === status) {
      throw new AppError("CONFLICT", {
        detail: "The barangay is already in the requested state",
        logFields: { barangayId: id, status },
      });
    }

    const moved = await markBarangayStatus(context, tx, id, status);

    if (moved === null) {
      throw missingBarangay(id);
    }

    await writeAuditLog(context, tx, {
      entityType: BARANGAY_ENTITY_TYPE,
      entityId: moved.id,
      barangayId: moved.id,
      action: STATUS_EVENTS[status],
      diff: buildAuditDiff(
        { status: previous.status },
        { status: moved.status },
      ),
    });

    return moved;
  });
}

/**
 * The row under its write lock, or the refusal both mutations share.
 *
 * The lock is what makes the before value the audit row claims the one the
 * mutation was applied to. The predicate is the tenant's, so an id naming
 * another municipality's barangay is refused here — identically to an id naming
 * nothing at all, which is what §15 and CODING_STANDARDS 7.2 require: the
 * refusal must not confirm that the row exists somewhere else.
 */
async function requireBarangay(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  id: string,
): Promise<BarangayRecord> {
  const barangay = await lockBarangay(context, tx, id);

  if (barangay === null) {
    throw missingBarangay(id);
  }

  return barangay;
}

function missingBarangay(id: string): AppError {
  return new AppError("NOT_FOUND", {
    detail: "This municipality has no barangay with that id",
    logFields: { barangayId: id },
  });
}
