// The narrow files rather than `@/modules/duplicates`, which re-exports the
// repository and the database client with it. The types are erased, so the
// barrel would compile — but §53's merge form imports this file for
// `DuplicateMergePayload`, and `tests/unit/client-server-boundary.test.ts`
// only scans files carrying the `"use client"` directive, so a value import
// added here later would reach the browser bundle and fail `pnpm build`
// outside the pull-request gate (CODING_STANDARDS 6.6).
import type { DuplicateSignalMatch } from "@/modules/duplicates/contract";
import type {
  DuplicateMergeSubject,
  ResidentMerge,
} from "@/modules/duplicates/merge";
import type { MergeFieldValues } from "@/modules/duplicates/merge-contract";

/**
 * What §53's merge screen is drawn from, and what a merge answers with
 * (PRD §44, §53, §73; ADR-0006; #96).
 *
 * No `municipalityId`, for `./payload.ts`'s reason: every record in a response
 * belongs to the hostname's tenant and there was no parameter that could have
 * named another (§14, CODING_STANDARDS 1.1).
 *
 * **The two records travel whole here and minimized on the queue**, which is
 * the one place this phase widens §73 and the ticket is the argument. A
 * reviewer answers "are these the same person" and is shown what answers it.
 * An administrator performing the merge answers "which record's spelling of
 * this surname, and which record's address, does the register keep" — field by
 * field, for every field §39 has — so a field withheld from them is a field the
 * merge resolves without them. `org:duplicate:merge` is what separates the two
 * readers, and `role-matrix.ts` gives it to administrators only.
 */

/** One side of the comparison: which record it is, and everything §39 holds
 * about it. */
export type DuplicateMergeRecordPayload = {
  id: string;
  /**
   * The code that survives if this record does — the single most consequential
   * thing on the screen, because it is what is written on forms and read out
   * over the phone, and choosing the survivor *is* choosing it (ADR-0003).
   */
  residentCode: string;
  barangayId: string;
  barangayName: string;
  /**
   * §39's fields, as the pair is compared over them.
   *
   * One object rather than fourteen properties, so the form iterates
   * `RESIDENT_MERGE_FIELDS` and compares `a.values[field]` with
   * `b.values[field]` — which is the same pure `contestedMergeFields` the
   * server refuses a missing choice with, applied to the same values. A
   * flattened record would invite the screen to compare its own way.
   */
  values: MergeFieldValues;
};

/**
 * One confirmed candidate, ready to merge.
 *
 * The score, the threshold and the reasons travel as they do on the queue: an
 * administrator about to consolidate two records is entitled to see why the
 * system raised them, and the reasons are the recorded ones rather than any
 * derived now.
 *
 * `residentA` and `residentB` keep the table's canonical naming and its order,
 * so the record on the left of the queue's card is the record on the left of
 * this screen. Neither side is proposed as the survivor and there is no field
 * that could be: **nothing picks one for the administrator** (§53, ADR-0006).
 */
export type DuplicateMergePayload = {
  id: string;
  score: number;
  threshold: number;
  signals: readonly DuplicateSignalMatch[];
  detectedAt: string;
  residentA: DuplicateMergeRecordPayload;
  residentB: DuplicateMergeRecordPayload;
};

/**
 * What a completed merge answers with: which record survived, which was
 * absorbed, and what else the merge settled.
 *
 * The survivor's id is what the caller navigates to — the merged-away id would
 * redirect there anyway, and sending the destination rather than a redirect to
 * it saves the screen a round trip it would otherwise make on every merge.
 *
 * `resolvedCandidateIds` is on the wire because it is a consequence the
 * administrator did not ask for: their merge closed other pending pairs naming
 * the record it absorbed, and a screen that could not say so would leave them
 * to discover it from a queue that shrank.
 */
export type DuplicateMergeResultPayload = {
  candidateId: string;
  survivorId: string;
  survivorResidentCode: string;
  mergedResidentId: string;
  mergedResidentCode: string;
  resolvedCandidateIds: readonly string[];
};

/**
 * The comparison as a caller sees it.
 *
 * A function and not a spread at the call site, so the two records are built
 * the same way.
 *
 * The two value objects are handed in rather than picked here, and that keeps
 * the property the note at the top of this file is about: which §39 fields a
 * merge is about is `merge-contract.ts`'s answer and reading them off a record
 * is `residentMergeValues`, which lives with the transaction — so this file
 * still imports no value from anywhere and the merge form can import its
 * types.
 */
export function duplicateMergePayload(
  subject: DuplicateMergeSubject,
  values: { readonly residentA: MergeFieldValues; readonly residentB: MergeFieldValues },
): DuplicateMergePayload {
  return {
    id: subject.candidate.id,
    score: subject.candidate.score,
    threshold: subject.candidate.threshold,
    signals: subject.candidate.signals,
    detectedAt: subject.candidate.detectedAt.toISOString(),
    residentA: mergeRecordPayload(subject.residentA, values.residentA),
    residentB: mergeRecordPayload(subject.residentB, values.residentB),
  };
}

function mergeRecordPayload(
  record: { id: string; residentCode: string; barangayId: string; barangayName: string },
  values: MergeFieldValues,
): DuplicateMergeRecordPayload {
  return {
    id: record.id,
    residentCode: record.residentCode,
    barangayId: record.barangayId,
    barangayName: record.barangayName,
    values,
  };
}

/** A completed merge as a caller sees it. */
export function duplicateMergeResultPayload(
  merge: ResidentMerge,
): DuplicateMergeResultPayload {
  return {
    candidateId: merge.candidate.id,
    survivorId: merge.survivor.id,
    survivorResidentCode: merge.survivor.residentCode,
    mergedResidentId: merge.mergedAway.id,
    mergedResidentCode: merge.mergedAway.residentCode,
    resolvedCandidateIds: merge.resolvedCandidateIds,
  };
}
