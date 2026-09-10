import { buildAuditDiff, type AuditDiff, type AuditRecord } from "@/modules/audit";

import type { ResidentRecord } from "./repository";

/**
 * What §46 records about a resident, for both of the mutations that record one
 * (PRD §46, §73; #73, #74).
 *
 * Its own file rather than a private function in `./registration.ts`, because
 * #74's edit builds §46's before-and-after diff from the same projection the
 * registration's create diff was built from. Two copies would be two answers
 * to "which fields does the trail carry", and the copies would diverge at the
 * first field §39 gains — leaving an edit whose `changed_fields` cannot be
 * compared with the creation it changed.
 *
 * The identity, the address and the classification inputs — the things a later
 * reader needs to answer "what was filed or changed, and by whom". `id`,
 * `municipality_id` and `barangay_id` are absent because the audit row already
 * carries all three in its own columns, and the timestamps are absent because
 * they are the row's own record of the write rather than anybody's change.
 *
 * **The mobile number's value is deliberately absent, and its presence is
 * not**, which is the one non-obvious entry here. §73 asks for data
 * minimization and least-privilege access, and the number is on the wire only
 * for a caller holding `org:resident:update` — but the audit trail is a
 * *different* surface with a different grant (`org:audit:read`), held by a
 * municipal employee who is explicitly not entitled to the number. Copying it
 * into `new_values` would hand it to them through a side door and defeat the
 * rule at the surface that enforces it.
 *
 * Recording nothing at all would go too far the other way: §46 and #7's story
 * 21 want every change attributable, and a contact detail that appeared with
 * nobody accountable for it is exactly what the trail is for. So
 * `mobileNumberRecorded` travels — whether the record now carries a number,
 * and not which one. It is a derived fact rather than the column, and the name
 * says so. An edit therefore shows an auditor that somebody set, changed the
 * presence of, or cleared a resident's contact number and who; the number
 * itself is read from the record, behind the permission that governs it.
 *
 * The presence flag alone is not enough for an *edit*, and that is what
 * `auditableEditDiff` below exists for: replacing one number with another
 * leaves the flag `true` on both sides, so a trail built from this projection
 * alone would report an edit with no changed field at all. #74 asks the audit
 * row to name the changed fields, so the field is named and only its value is
 * withheld.
 */
export function auditableResident(record: ResidentRecord): AuditRecord {
  return {
    residentCode: record.residentCode,
    firstName: record.firstName,
    middleName: record.middleName,
    lastName: record.lastName,
    suffix: record.suffix,
    dateOfBirth: record.dateOfBirth,
    sex: record.sex,
    civilStatus: record.civilStatus,
    citizenship: record.citizenship,
    purokSitio: record.purokSitio,
    houseNumber: record.houseNumber,
    street: record.street,
    additionalAddress: record.additionalAddress,
    email: record.email,
    mobileNumberRecorded: record.mobileNumber !== null,
    status: record.status,
  };
}

/**
 * What an auditor is told about a contact number that moved: that it did.
 *
 * A constant rather than an omission, because `previous_values` and
 * `new_values` are read as a pair and a key present in one and absent from
 * the other reads as "there was none" — which for a number replaced by
 * another number is false. It is a marker and never a value: it does not
 * shorten, hash or partially mask the number, because a fingerprint of an
 * eleven-digit space is the number (§73).
 */
export const CONTACT_VALUE_WITHHELD = "[withheld]";

/**
 * §46's diff for an **edit**, with the contact number named but not disclosed
 * (#74).
 *
 * The base diff is the two projections compared, which is what makes
 * `changed_fields` name what actually moved rather than what the patch
 * mentioned: a field resent with its current value is not a change, and a
 * cleared optional detail is. On top of that, one field the projection
 * deliberately cannot see: a number replaced by another number moves nothing
 * in `auditableResident`, so it is added here, from the records themselves,
 * with `CONTACT_VALUE_WITHHELD` on both sides.
 *
 * The result is the two halves of #74's requirement held apart rather than
 * traded off: the row names every §39 field that changed, and the one value
 * `org:audit:read` is not entitled to is the one value it does not carry.
 *
 * Only for an edit, and the asymmetry is real rather than an oversight. A
 * registration has no "before", so `mobileNumberRecorded` *is* the whole fact
 * there is to record — whether this registration captured a number — and
 * adding a marker beside it would say the same thing twice in a row nobody
 * can compare against anything.
 */
export function auditableEditDiff(
  previous: ResidentRecord,
  next: ResidentRecord,
): AuditDiff | null {
  const diff = buildAuditDiff(auditableResident(previous), auditableResident(next));

  if (previous.mobileNumber === next.mobileNumber) {
    return diff;
  }

  const changed = diff ?? { previousValues: {}, newValues: {}, changedFields: [] };

  return {
    previousValues: {
      ...changed.previousValues,
      mobileNumber: previous.mobileNumber === null ? null : CONTACT_VALUE_WITHHELD,
    },
    newValues: {
      ...changed.newValues,
      mobileNumber: next.mobileNumber === null ? null : CONTACT_VALUE_WITHHELD,
    },
    changedFields: [...changed.changedFields, "mobileNumber"],
  };
}
