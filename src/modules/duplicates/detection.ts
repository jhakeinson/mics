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
 *
 * **A detection that fails takes that transaction down with it** (#92b);
 * `detectDuplicates` is where the reasoning for that is written down.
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
 *
 * ## A detection that fails fails the registration (#92b)
 *
 * There is one behaviour and no way to configure a second. It is a close call
 * and the side that lost shipped first, so both are written down.
 *
 * **The rejected argument** is §35's failsafe reasoning, the one
 * CODING_STANDARDS 5.2 applies to a flag provider: a clerk with a resident in
 * front of them is trying to file a record, matching is a warning about that
 * record rather than a precondition for it, and refusing the registration
 * because a trigram query failed turns a data-quality feature into an outage
 * of the registry's primary function. Under it detection caught its own
 * failures, logged them, returned no candidates and let the write proceed.
 *
 * **Why it lost.** §84's atomicity, which #92 already claims here — the
 * resident, its audit row and its candidates commit or roll back as one — is
 * only worth anything if the matching is part of what commits. A record
 * written past a detection that never ran is a record whose duplicate can
 * enter the registry unflagged and be found months later by a human, at the
 * one moment nobody can act on it (§7's story 1); and the clerk who could have
 * resolved it saw a success. A log line nobody is watching is not a control.
 * The trade is deliberate: a fault in the trigram path stops registrations in
 * that municipality, which is loud, attributable and gets fixed — as against a
 * quiet, unbounded accumulation of unmatched records that no later query can
 * tell apart from records that genuinely matched nothing.
 *
 * **The failsafe reasoning still holds where it was written.** A tenant
 * *without* `duplicate_detection` registers exactly as it did before #92 and
 * runs no matching at all; that is the capability being absent, which the
 * route decides and `ResidentDuplicateDetection` carries as `null`. This is
 * about detection *failing*, which is not a state anyone chose.
 *
 * **It is still logged** (§86, §7's story 21, CODING_STANDARDS 7.3): at
 * `error`, naming the capability and carrying the correlation id the rest of
 * the request carries, so the operator sees which subsystem failed and not
 * only that the request did. The resident's own details are not logged — they
 * are §73's data, and the correlation id is what ties this line to the request
 * that has them. The line is now a companion to a failed request rather than
 * the only trace of a silent loss, which is why it is a rethrow and not a
 * report.
 *
 * **There is no savepoint.** #92 ran the query in a nested transaction because
 * a failed statement poisons a PostgreSQL transaction and the enclosing one
 * had to stay usable for the insert that followed. Nothing follows a failure
 * now, so a `SAVEPOINT` that is never rolled back to would be machinery
 * suggesting a recovery that does not exist.
 */
export async function detectDuplicates(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  subject: DuplicateDetectionSubject,
  configuration: DuplicateScoringConfiguration,
): Promise<readonly PossibleDuplicate[]> {
  try {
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
  } catch (cause) {
    await reportDetectionFailure(subject, cause);

    throw cause;
  }
}

/**
 * §86's line for a detection that did not happen, and §73's limits on what it
 * may say.
 *
 * **It never throws.** Reporting runs on the way to a rethrow, so a fault in
 * the reporting — `requestLogger` reads `headers()`, which a caller outside a
 * request scope does not have — would otherwise replace `cause` and lose the
 * detection failure it was called about. A missing log line costs the operator
 * one line; a swallowed `cause` costs them the fault.
 *
 * The message says what this function knows. It does not say the registration
 * was refused: the caller decides what a throw means to it, and #94's edit and
 * #95's queue reach the same detection.
 */
async function reportDetectionFailure(
  subject: DuplicateDetectionSubject,
  cause: unknown,
): Promise<void> {
  try {
    const logger = await requestLogger();

    logger.error("Duplicate detection failed; the failure was not survived", {
      featureFlag: DUPLICATE_DETECTION_FLAG,
      // The resident the detection was *for*, when there is one. On the create
      // path there is not, which is itself worth seeing in the line.
      subjectResidentId: subject.residentId,
      errorMessage: cause instanceof Error ? cause.message : String(cause),
      errorName: cause instanceof Error ? cause.name : typeof cause,
    });
  } catch {
    // Deliberately nothing: see above.
  }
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
