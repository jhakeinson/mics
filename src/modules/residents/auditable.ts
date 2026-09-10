import type { AuditRecord } from "@/modules/audit";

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
 * A consequence worth naming rather than discovering: an edit that replaces
 * one mobile number with another changes no key here, so §46's diff for it
 * names the other fields only — and an edit that changes *nothing but* the
 * number produces an audit row with no changed field at all. That is the trade
 * §73 asks for, and the row is still written, still attributed, and still
 * timestamped, so the fact that somebody edited the record is not lost.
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
