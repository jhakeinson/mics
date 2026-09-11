import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { requestLogger } from "@/lib/logging/server";
import { normalizeResidentName } from "@/modules/residents/normalization";

import { DUPLICATE_DETECTION_FLAG } from "./capability";
import type { DuplicateScoringConfiguration } from "./configuration";
import { MAX_DUPLICATE_CANDIDATES, type PossibleDuplicate } from "./contract";
import { findSimilarResidents, type DuplicateCandidateRow } from "./repository";
import { scoreDuplicate, type DuplicateSubject } from "./scoring";

/**
 * §45's "Run Duplicate Detection" — the step between validating a resident's
 * details and writing them (PRD §41, §42, §45, §84, §86; #92).
 *
 * Two halves, and the split is the point. The **query** narrows: one
 * trigram-indexed predicate over the municipality's residents, bounded to a
 * page of candidates. The **scoring** decides: pure TypeScript over the rows
 * that came back, from a configuration handed in. Nothing about the matching
 * rule lives in SQL, and nothing about retrieval lives in the scorer — which
 * is what makes §42's weights tunable (#98) without a migration and testable
 * without a database (CODING_STANDARDS 8.1).
 *
 * It runs **inside the caller's transaction** (§84) and opens none of its own:
 * the resident, its audit row and the candidates it raised commit or roll back
 * together, and there is no outcome in which a resident exists and the
 * candidates it raised do not.
 */

/**
 * Everything about a resident detection needs, whether or not that resident
 * has been written yet.
 *
 * `residentId` is `null` on the create path — §45 runs detection *before* the
 * record exists — and an id everywhere else. It is what excludes the subject
 * from matching itself and what lets a pair already decided `NOT_DUPLICATE`
 * stay quiet (§7's story 10); with no id there is neither a row to exclude nor
 * a pair that could have been decided.
 */
export type DuplicateDetectionSubject = DuplicateSubject & {
  readonly residentId: string | null;
};

/**
 * The residents this one may already be, worst first (§42, §43).
 *
 * Bounded to the tenant by the repository's predicate and to nothing narrower:
 * §42's barangay is a signal and not a filter, so a registration can match a
 * resident in a barangay the clerk has no scope over, and it is returned with
 * the same details as one in their own. What proceeding past such a match does
 * *not* do is decide it — see `recordDuplicateDecisions`.
 *
 * Sorted by score and then by resident code, so a dialog listing two equally
 * scored candidates lists them in the same order twice. The scores come from
 * one configuration, so comparing them is meaningful.
 *
 * **The sort is what the fetch bound exists to make honest.** The query can
 * only order by name similarity, which is not the score — an exact name with a
 * transposed birth date outscores a closer name that agrees on nothing else —
 * so the rows are fetched wide, reordered here by what they are actually worth,
 * and only then cut to the number §43's dialog can show
 * (`MAX_DUPLICATE_CANDIDATES`).
 */
export async function detectDuplicates(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  subject: DuplicateDetectionSubject,
  configuration: DuplicateScoringConfiguration,
): Promise<readonly PossibleDuplicate[]> {
  const rows = await findSimilarResidents(context, tx, {
    normalizedName: normalizeResidentName(subject),
    residentId: subject.residentId,
  });

  return rows
    .map((row) => candidateFrom(subject, row, configuration))
    .filter((candidate): candidate is PossibleDuplicate => candidate !== null)
    .sort(
      (one, other) =>
        other.score - one.score ||
        one.resident.residentCode.localeCompare(other.resident.residentCode),
    )
    .slice(0, MAX_DUPLICATE_CANDIDATES);
}

/** One fetched row scored against the subject, or nothing if it fell short. */
function candidateFrom(
  subject: DuplicateSubject,
  row: DuplicateCandidateRow,
  configuration: DuplicateScoringConfiguration,
): PossibleDuplicate | null {
  const score = scoreDuplicate(subject, row, configuration);

  if (!score.reachedThreshold) {
    return null;
  }

  return {
    // §43's fields and no others: the row carries the address and the mobile
    // number because the *scoring* needed them, and §73's minimization is why
    // they stop here (`DuplicateCandidateResident`).
    resident: {
      id: row.id,
      residentCode: row.residentCode,
      firstName: row.firstName,
      middleName: row.middleName,
      lastName: row.lastName,
      suffix: row.suffix,
      dateOfBirth: row.dateOfBirth,
      barangayId: row.barangayId,
      barangayName: row.barangayName,
    },
    score: score.score,
    threshold: score.threshold,
    signals: score.signals,
  };
}

/**
 * Detection that degrades instead of taking the registration down with it
 * (§35's failsafe, §86; #92, §7's story 21).
 *
 * **Why a failure is survivable here.** A clerk with a resident in front of
 * them is trying to file a record; matching is a warning about that record and
 * not a precondition for it. Refusing the registration because the trigram
 * query failed would turn a data-quality feature into an outage of the
 * registry's primary function, which is the same reasoning
 * CODING_STANDARDS 5.2 applies to a flag provider failing.
 *
 * **Why it must still be loud.** A detection that silently returns nothing is
 * indistinguishable from a detection that found nothing, and nothing else in
 * the system would ever report it — the registration succeeds, the clerk sees
 * no warning, and the duplicate is found months later by a human. So the
 * failure is logged at `error` with the correlation id the rest of the request
 * carries (§86, CODING_STANDARDS 7.3), naming the capability and the
 * transaction it happened in. The resident's own details are not logged: they
 * are §73's data, and the correlation id is what ties the line to the request
 * that has them.
 *
 * **The savepoint is load-bearing.** A statement that fails inside a
 * PostgreSQL transaction poisons it — every statement after it is refused
 * until a rollback — so catching the error is not enough to keep the
 * registration alive. Running detection in a nested transaction makes it a
 * `SAVEPOINT`, and the failure rolls back to there, leaving the enclosing
 * transaction usable for the insert and the audit row that follow.
 */
export async function detectDuplicatesOrDegrade(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  subject: DuplicateDetectionSubject,
  configuration: DuplicateScoringConfiguration,
): Promise<readonly PossibleDuplicate[]> {
  try {
    return await tx.transaction((savepoint) =>
      detectDuplicates(context, savepoint, subject, configuration),
    );
  } catch (cause) {
    const logger = await requestLogger();

    logger.error("Duplicate detection failed; the registration was not matched", {
      featureFlag: DUPLICATE_DETECTION_FLAG,
      // The resident the detection was *for*, when there is one. On the create
      // path there is not, which is itself worth seeing in the line.
      subjectResidentId: subject.residentId,
      errorMessage: cause instanceof Error ? cause.message : String(cause),
      errorName: cause instanceof Error ? cause.name : typeof cause,
    });

    return [];
  }
}
