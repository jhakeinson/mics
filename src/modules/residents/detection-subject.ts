import {
  DUPLICATE_SUBJECT_DETAILS,
  type DuplicateSubjectDetail,
} from "@/modules/duplicates/scoring";
import type { DuplicateDetectionSubject } from "@/modules/duplicates/detection";

import type { UpdateResidentInput } from "./contract";
import type { ResidentRecord } from "./repository";

/**
 * The record a correction is *about to produce*, as §42 would score it — and
 * whether that correction touches anything §42 reads at all (PRD §39, §42,
 * §45; #94).
 *
 * §45's order is validate, normalize, detect, confirm, write. On the create
 * path the thing detected is the input, because there is nothing else. On the
 * edit path the input is a **patch**, and scoring it would be scoring a
 * fragment: a clerk correcting a misspelled surname sends `{lastName}` and
 * nothing about the birth date, the barangay or the address the record already
 * has. So the subject is the stored record with the patch merged over it —
 * "the detection scores the patched record, not the stored one", which is the
 * whole of why this file exists.
 *
 * **Pure, and free of the database, of drizzle and of zod**, so both halves are
 * testable without any of them (CODING_STANDARDS 8.1;
 * `tests/unit/resident-detection-subject.test.ts`). It reads the two types and
 * calls nothing.
 *
 * Nothing here normalizes. `scoreDuplicate` normalizes both sides itself
 * through ADR-0007's single implementation, and a merge that folded values on
 * the way past would be a second normalizer in the one phase that must not
 * grow one.
 */

/**
 * The stored record with the patch merged over it, ready to be scored.
 *
 * `undefined` is the only value that means *unchanged*, which is
 * `updateResidentInput`'s own semantics read exactly: a key the caller did not
 * send is absent from the parsed patch, and a key sent as `null` — or as the
 * `""` an emptied input sends — is a detail the clerk **cleared**. `??` would
 * collapse the two and quietly re-apply a middle name somebody had just
 * removed, so the test is against `undefined` and not against falsiness.
 *
 * `residentId` is the record's own, which is what gives the edit path the two
 * exclusions the create path has no need of: detection will not match the
 * record against itself, and will not re-raise a pair somebody has already
 * decided it belongs to (`findSimilarResidents`).
 *
 * `barangayId` is the record's and is not merged, because there is nothing to
 * merge it from: §22.1 makes a record's barangay the one it was filed in and
 * `updateResidentInput` has no key for it. A correction cannot move a resident
 * to another barangay, so §42's barangay signal is measured against where the
 * record actually is.
 */
export function patchedDetectionSubject(
  current: ResidentRecord,
  patch: UpdateResidentInput,
): DuplicateDetectionSubject {
  return {
    residentId: current.id,
    barangayId: current.barangayId,
    firstName: corrected(patch.firstName, current.firstName),
    middleName: corrected(patch.middleName, current.middleName),
    lastName: corrected(patch.lastName, current.lastName),
    suffix: corrected(patch.suffix, current.suffix),
    dateOfBirth: corrected(patch.dateOfBirth, current.dateOfBirth),
    sex: corrected(patch.sex, current.sex),
    purokSitio: corrected(patch.purokSitio, current.purokSitio),
    houseNumber: corrected(patch.houseNumber, current.houseNumber),
    street: corrected(patch.street, current.street),
    additionalAddress: corrected(patch.additionalAddress, current.additionalAddress),
    mobileNumber: corrected(patch.mobileNumber, current.mobileNumber),
  };
}

/**
 * Whether this correction moves a field §42 scores on — the question that
 * decides whether an edit runs matching at all (#94).
 *
 * Two conditions, and both are needed. A detail must be **named** by the patch,
 * because an absent key is the column keeping its value rather than a clear;
 * and its value must **differ** from the stored one, because a form that
 * resends a field untouched has changed nothing — the same reading of "changed"
 * `auditableEditDiff` takes of §46's `changed_fields`, and for the same reason.
 *
 * Driven from `DUPLICATE_SUBJECT_DETAILS` rather than from a list written here,
 * so a signal added to §42 widens this trigger by itself. A hand-maintained
 * copy would decay into an edit that silently stops re-scoring the field
 * somebody just made matter (`@/modules/duplicates/scoring`).
 *
 * ## The one place #94's acceptance criteria are not honoured literally
 *
 * The ticket's rule is "an edit that changes nothing detection reads raises
 * nothing", and it illustrates it with *an address correction, a civil status*.
 * The rule is implemented exactly; the first half of the example is not,
 * because it is mistaken about §42. A civil status — and a citizenship, and an
 * email — genuinely change nothing detection reads and are not among the
 * details above. An **address** is one of §42's supporting signals: the PRD
 * lists Address, House number, Purok and Mobile number under *Supporting*, and
 * `scoreDuplicate` fires on all four. An address correction can therefore lift
 * a pair that sat under the cutoff over it, and declining to re-score would
 * mean the supporting signals were only ever consulted on the create path.
 *
 * The example still reads as true in ordinary use, which is why this is a
 * narrow correctness point rather than a behaviour clerks will notice: a pair
 * already settled is silenced by `notAlreadyDecided` whatever a later edit
 * touches, so correcting the address of a record whose matches were dealt with
 * at registration raises nothing at all.
 */
export function patchMovesDetectionSignals(
  current: ResidentRecord,
  patch: UpdateResidentInput,
): boolean {
  const details = Object.keys(DUPLICATE_SUBJECT_DETAILS) as DuplicateSubjectDetail[];

  return details.some(
    (detail) =>
      Object.hasOwn(patch, detail) &&
      (patch[detail] ?? null) !== (current[detail] ?? null),
  );
}

/** One field of the merged record: the correction when there is one, the
 * stored value when there is not. */
function corrected<Value>(patched: Value | undefined, stored: Value): Value {
  return patched === undefined ? stored : patched;
}
