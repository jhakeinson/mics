import { and, desc, eq, isNull, ne, notExists, or, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  DUPLICATE_CANDIDATE_NOT_DUPLICATE,
  DUPLICATE_CANDIDATE_PENDING,
  barangays,
  duplicateCandidates,
  residents,
  type DuplicateCandidate,
} from "@/db/schema";
import { tenantOwned } from "@/db/tenant-scope";
import type {
  BarangayScopedRequestContext,
  TenantRequestContext,
} from "@/lib/auth/tenant-request-context";
import { RESIDENT_NAME_SIMILARITY_THRESHOLD } from "@/modules/residents/search";

import {
  DUPLICATE_CANDIDATE_FETCH_LIMIT,
  type PossibleDuplicate,
} from "./contract";
import { settlesDuplicate } from "./decision";
import { duplicatePair } from "./pair";

/**
 * §42's candidate rows, read and written (PRD §41, §42, §44, §61; #92).
 *
 * Every function takes a request context first, so a call without a tenant
 * fails to compile (ADR-0002), and the predicate is applied here rather than
 * by a caller (§61, CODING_STANDARDS 1.2).
 *
 * **The tenant predicate is `tenantOwned` and not `actorScoped`, and that is
 * the most consequential line in this file.** §42 makes the barangay a
 * *signal*, not a filter: a person registered in two barangays is exactly the
 * duplicate §7's story 18 wants found, and a query narrowed to the clerk's own
 * barangay could never find one. So detection reaches every resident of the
 * municipality and stops there — the municipality is the boundary, and
 * cross-municipality detection is out of the MVP's scope by §8's own words.
 *
 * What the actor's scope decides instead is what may be *concluded*: see
 * `recordDuplicateDecisions`, where a pair reaching outside the actor's
 * barangay is left `PENDING` rather than decided. Reading a match and deciding
 * a match are two questions, and only the second is the barangay's.
 */

/**
 * A resident detection has fetched, with everything §42 scores on and §43
 * draws.
 *
 * Wider than `DuplicateCandidateResident` on the wire, and narrower than
 * `ResidentRecord`: the supporting signals are scored against these columns in
 * application code, and then §73's minimization decides how little of that
 * reaches the clerk. `normalized_name` is not here — it is what the *query*
 * narrows by, and the scorer normalizes both sides itself (ADR-0007).
 */
export type DuplicateCandidateRow = {
  id: string;
  residentCode: string;
  barangayId: string;
  barangayName: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  suffix: string | null;
  dateOfBirth: string;
  sex: "MALE" | "FEMALE";
  purokSitio: string | null;
  houseNumber: string | null;
  street: string | null;
  additionalAddress: string | null;
  mobileNumber: string | null;
};

const CANDIDATE_COLUMNS = {
  id: residents.id,
  residentCode: residents.residentCode,
  barangayId: residents.barangayId,
  barangayName: barangays.name,
  firstName: residents.firstName,
  middleName: residents.middleName,
  lastName: residents.lastName,
  suffix: residents.suffix,
  dateOfBirth: residents.dateOfBirth,
  sex: residents.sex,
  purokSitio: residents.purokSitio,
  houseNumber: residents.houseNumber,
  street: residents.street,
  additionalAddress: residents.additionalAddress,
  mobileNumber: residents.mobileNumber,
} as const;

/** Which resident detection is about, when there already is one. */
export type DuplicateSubjectRow = {
  /**
   * The normalized name to narrow by — ADR-0007's stored value, produced by
   * the same `normalizeResidentName` the column was written with.
   */
  readonly normalizedName: string;
  /**
   * The resident being detected *for*, when it exists.
   *
   * `null` on the create path, where the record has not been written yet: §45
   * runs detection between validating the input and creating the resident, so
   * there is no id to exclude and no decided pair to have been recorded
   * against one. It is a real id on every later path — #94's edit, and any
   * re-detection — and it is what makes the two exclusions below possible at
   * all.
   */
  readonly residentId: string | null;
};

/**
 * The residents worth scoring against this one (§42, §51, §82, §83).
 *
 * **Narrowed by the name alone**, which is correct rather than convenient: no
 * combination of §42's other signals can reach the default threshold without a
 * name signal (`./configuration.ts` states the arithmetic and
 * `tests/unit/duplicate-scoring.test.ts` pins it), so a row this query does
 * not return is a row the scorer would have rejected. Adding the birth date as
 * a second `or` branch would be a predicate with no index behind it, and an
 * `or` whose branch has no index is a sequential scan over the whole tenant
 * however good the other one is — at §82's hundreds of thousands of residents
 * that is every registration reading the registry.
 *
 * The predicate is `normalized_name % term` narrowed by an explicit
 * `similarity(...) >=`, which is the same pair §51's search uses and for the
 * same reason: `%` is what keeps `residents_normalized_name_trgm_idx` in the
 * plan, and the comparison is the cutoff *this application* chose rather than
 * whatever `pg_trgm.similarity_threshold` is set to. The exact-name half of
 * §42's "exact match on normalized name, then similarity" needs no branch of
 * its own — two identical strings have a similarity of 1.
 *
 * Three things are excluded:
 *
 * * **The subject itself**, which would otherwise be a perfect match with
 *   itself on every path where the row already exists.
 * * **Records that are not in circulation.** `ACTIVE` and not soft-deleted:
 *   §47's archived record was removed from the registry deliberately and
 *   warning about it would ask a clerk to reconsider a decision somebody
 *   already took, and §44's `MERGED` record is one half of a consolidation
 *   that has already happened. (#91 owns the shared lifecycle predicate in the
 *   residents repository; this is detection's own and is written here rather
 *   than reaching across into it.)
 * * **Pairs already decided `NOT_DUPLICATE`** — §7's story 10, "a candidate
 *   marked not-a-duplicate stays quiet". Asked from both ends of the pair,
 *   because which id sorts first is an accident of when the two were minted.
 *
 * Ordered by similarity and capped at `DUPLICATE_CANDIDATE_FETCH_LIMIT`, which
 * is the *fetch* bound and deliberately wider than the number of candidates a
 * detection raises: similarity is the only ordering a query has, and it is not
 * the score — so cutting here at the answer's size would drop a
 * transposed-birth-date match with an exact name in favour of a closer name
 * that agrees on nothing (§50.1, CODING_STANDARDS 4.7: the window is the
 * query's, never a slice taken after).
 */
export async function findSimilarResidents(
  context: TenantRequestContext,
  db: SchemaDatabase,
  subject: DuplicateSubjectRow,
): Promise<DuplicateCandidateRow[]> {
  const similarity = sql<number>`similarity(${residents.normalizedName}, ${subject.normalizedName})`;

  return db
    .select(CANDIDATE_COLUMNS)
    .from(residents)
    .innerJoin(barangays, eq(barangays.id, residents.barangayId))
    .where(
      tenantOwned(
        context,
        residents,
        sql`${residents.normalizedName} % ${subject.normalizedName}`,
        sql`${similarity} >= ${RESIDENT_NAME_SIMILARITY_THRESHOLD}`,
        eq(residents.status, "ACTIVE"),
        isNull(residents.deletedAt),
        subject.residentId === null ? undefined : ne(residents.id, subject.residentId),
        subject.residentId === null
          ? undefined
          : notAlreadyDecided(context, db, subject.residentId),
      ),
    )
    .orderBy(desc(similarity))
    .limit(DUPLICATE_CANDIDATE_FETCH_LIMIT);
}

/**
 * "This pair has not been settled as two different people" (§44, §7's story
 * 10).
 *
 * A correlated `exists` against the candidate row rather than a join, so the
 * candidate table narrows the residents query instead of multiplying it, and
 * so the predicate composes into `tenantOwned`'s conjunction like any other
 * condition.
 *
 * Both directions are tested because the subject's id may sort either side of
 * the candidate's, and the tenant predicate is repeated *inside* the subquery:
 * the pair's own `municipality_id` is the tenant's by the table's composite
 * foreign keys, but a subquery that relied on that would be a tenant predicate
 * derived from a constraint rather than written (CODING_STANDARDS 1.2).
 *
 * Only `NOT_DUPLICATE` silences a pair. A `PENDING` one has not been decided,
 * and a `CONFIRMED_DUPLICATE` or `MERGED` one was decided the other way — none
 * of the three is a reason to stop telling a clerk about it.
 */
function notAlreadyDecided(
  context: TenantRequestContext,
  db: SchemaDatabase,
  residentId: string,
) {
  return notExists(
    db
      .select({ decided: sql`1` })
      .from(duplicateCandidates)
      .where(
        tenantOwned(
          context,
          duplicateCandidates,
          eq(duplicateCandidates.status, DUPLICATE_CANDIDATE_NOT_DUPLICATE),
          or(
            and(
              eq(duplicateCandidates.residentAId, residentId),
              eq(duplicateCandidates.residentBId, residents.id),
            ),
            and(
              eq(duplicateCandidates.residentAId, residents.id),
              eq(duplicateCandidates.residentBId, residentId),
            ),
          ),
        ),
      ),
  );
}

/**
 * Records §44's candidate rows for a registration the clerk proceeded with
 * (§7's story 4, §44, §84; #92).
 *
 * Takes the candidates detection raised, exactly as it raised them. There is
 * nothing for a caller to rebuild or re-derive: the score, the threshold and
 * the signals stored against the pair are the ones that were measured, and the
 * barangay the decision turns on is the one already on the candidate. A caller
 * assembling a second shape to hand over here would be a second place the
 * stored explanation could diverge from the one the clerk was shown.
 *
 * **Whether a pair is decided or merely raised is the barangay's question, and
 * it is answered here rather than by the caller.** A clerk who says "this is a
 * different person" has said it about two records, and they are only entitled
 * to say it when both of them are theirs: the registration is always in the
 * actor's own barangay — `requireResidentRegistrar` refuses a
 * municipality-wide actor — so the test is whether the *candidate* is too.
 *
 * * **Both inside the actor's barangay** → `NOT_DUPLICATE`, with the actor and
 *   the time. The pair is settled and detection will not raise it again.
 * * **The candidate somewhere else** → `PENDING`, with nobody's name on it,
 *   even though the clerk proceeded. Neither barangay solely owns such a pair,
 *   which is the reasoning §21.3 already gives for a municipal employee
 *   holding `org:duplicate:read` without `org:duplicate:review` — and it is
 *   what puts §7's story 18's cross-barangay duplicate in front of the reader
 *   who can act on it (#95's queue).
 *
 * The stored score, threshold and signals are the ones that were measured, not
 * the ones a reader would measure later: the weights are tunable (#98) and the
 * records themselves are editable, so an explanation recomputed on read would
 * quietly rewrite why the pair was raised.
 *
 * `onConflictDoNothing` on the pair's unique constraint. On the create path the
 * subject is a resident that did not exist a moment ago, so no row for the pair
 * can exist and the clause never fires; it is there because an
 * `ON CONFLICT`-less insert would turn a pair raised twice into a 500 for the
 * clerk, and because #94's edit path reaches this with a subject that has
 * history. What it deliberately does not do is *overwrite* an existing
 * candidate — a decision already recorded against a pair is not this
 * registration's to replace.
 *
 * Takes the transaction it is given and opens none: §84 puts the resident, its
 * audit row and its candidates in one transaction, and a repository that
 * opened its own would be the partial outcome that rules out
 * (CODING_STANDARDS 4.2, 4.3).
 */
export async function recordDuplicateDecisions(
  context: BarangayScopedRequestContext,
  tx: SchemaDatabase,
  residentId: string,
  candidates: readonly PossibleDuplicate[],
): Promise<void> {
  if (candidates.length === 0) {
    return;
  }

  const decidedAt = new Date();

  await tx
    .insert(duplicateCandidates)
    .values(
      candidates.map((candidate) => {
        // `./decision.ts` and not the comparison spelled here, because §43's
        // dialog words its proceed button off the same predicate: what the
        // clerk is told happened has to be what this row records (#93).
        const settled = settlesDuplicate(
          context.scope.barangayId,
          candidate.resident.barangayId,
        );

        return {
          municipalityId: context.municipalityId,
          ...duplicatePair(residentId, candidate.resident.id),
          score: candidate.score,
          threshold: candidate.threshold,
          signals: candidate.signals,
          status: settled
            ? DUPLICATE_CANDIDATE_NOT_DUPLICATE
            : DUPLICATE_CANDIDATE_PENDING,
          decidedBy: settled ? context.actorId : null,
          decidedAt: settled ? decidedAt : null,
        };
      }),
    )
    .onConflictDoNothing({
      target: [
        duplicateCandidates.municipalityId,
        duplicateCandidates.residentAId,
        duplicateCandidates.residentBId,
      ],
    });
}

/**
 * One pair's candidate row, if the tenant has one (§44, §61).
 *
 * The narrowest read this table has, and the one #95's queue will widen. It
 * exists here because "a candidate referencing another municipality's resident
 * cannot be read" is a property that needs a reader to be true of: the
 * predicate is `tenantOwned`, so a pair belonging to another municipality
 * matches nothing and is answered exactly as a pair naming nobody is (§15,
 * CODING_STANDARDS 7.2).
 *
 * Takes the two ids in either order and canonicalises them, so a caller cannot
 * miss a row by asking about the pair from the wrong end.
 */
export async function findDuplicateCandidate(
  context: TenantRequestContext,
  db: SchemaDatabase,
  one: string,
  other: string,
): Promise<DuplicateCandidate | null> {
  const pair = duplicatePair(one, other);

  const [row] = await db
    .select()
    .from(duplicateCandidates)
    .where(
      tenantOwned(
        context,
        duplicateCandidates,
        eq(duplicateCandidates.residentAId, pair.residentAId),
        eq(duplicateCandidates.residentBId, pair.residentBId),
      ),
    )
    .limit(1);

  return row ?? null;
}
