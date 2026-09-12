import type { DuplicateSignal } from "@/modules/duplicates/contract";

/**
 * §42's signals as the sentences a reviewer reads (PRD §42's "explain the
 * reasons for a match", §44; #95).
 *
 * Written rather than derived. Title-casing `DATE_OF_BIRTH_TRANSPOSED` would
 * put the column's spelling on screen and would say nothing about what actually
 * happened, which is that somebody typed two digits the wrong way round — the
 * reason a reviewer needs in order to judge the pair rather than merely to see
 * that it scored.
 *
 * **Each says what matched, and none says what the value was**, which is §73's
 * minimization applied to the explanation: "the mobile numbers are the same" is
 * the fact that helps somebody decide, and the number itself is not — and it is
 * deliberately not among the fields the pair's records travel with
 * (`DuplicateCandidateResident`). The two tiers of each of §42's strong signals
 * stay two sentences for the same reason they are two signals: "identical" and
 * "very similar" are different things to tell a person.
 *
 * A total record over the contract's own tuple, so a signal added to §42 is a
 * compile error here rather than a blank line in the reasons. A type-only
 * import, so a `"use client"` control may name a signal without pulling the
 * repository into the browser bundle (CODING_STANDARDS 6.6).
 */
export const DUPLICATE_SIGNAL_LABELS: Readonly<Record<DuplicateSignal, string>> = {
  NAME_EXACT: "The names are identical",
  NAME_SIMILAR: "The names are very similar",
  DATE_OF_BIRTH_EXACT: "Same date of birth",
  DATE_OF_BIRTH_TRANSPOSED: "Date of birth with two digits swapped",
  BARANGAY: "Same barangay",
  SEX: "Same sex",
  ADDRESS: "Same address",
  HOUSE_NUMBER: "Same house number",
  PUROK_SITIO: "Same purok or sitio",
  MOBILE_NUMBER: "Same mobile number",
  MIDDLE_NAME: "Same middle name",
};
