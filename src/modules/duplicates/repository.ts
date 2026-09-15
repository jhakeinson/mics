import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { SchemaDatabase } from "@/db/client";
import {
  DUPLICATE_CANDIDATE_CONFIRMED_DUPLICATE,
  DUPLICATE_CANDIDATE_MERGED,
  DUPLICATE_CANDIDATE_NOT_DUPLICATE,
  DUPLICATE_CANDIDATE_PENDING,
  barangays,
  duplicateCandidates,
  residentActive,
  residents,
  type DuplicateCandidate,
  type DuplicateCandidateDecided,
  type DuplicateCandidateStatus,
} from "@/db/schema";
import { tenantOwned } from "@/db/tenant-scope";
import type {
  ScopedRequestContext,
  TenantRequestContext,
} from "@/lib/auth/tenant-request-context";
import { RESIDENT_NAME_SIMILARITY_THRESHOLD } from "@/modules/residents/search";

import {
  DUPLICATE_CANDIDATE_FETCH_LIMIT,
  duplicateSignalMatches,
  type DuplicateCandidateResident,
  type DuplicateSignalMatch,
  type PossibleDuplicate,
} from "./contract";
import { settlesDuplicate } from "./decision";
import { duplicatePair } from "./pair";
import {
  MAX_DUPLICATE_QUEUE_PAGE_SIZE,
  type DuplicateQueueQuery,
} from "./review-contract";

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
 * * **Pairs somebody has already decided** — §7's story 10, "a candidate
 *   marked not-a-duplicate stays quiet", widened by #95 to every judgement
 *   §44 records: a pair a reviewer has settled is not re-raised the next time
 *   one of its two records is touched. Asked from both ends of the pair,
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
 * **Any status but `PENDING` silences a pair**, which is #95's rule and
 * supersedes #92's narrower one. `PENDING` is the state a pair is *raised* in
 * and nobody has judged it; every other value is somebody's recorded
 * judgement, and re-raising a pair a reviewer has already settled is exactly
 * the re-litigation §44's decisions exist to end — a clerk correcting a
 * spelling should not be asked again about a pair the municipality confirmed
 * last month and has yet to merge (§44, §7's story 10; #95).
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
          ne(duplicateCandidates.status, DUPLICATE_CANDIDATE_PENDING),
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
 * The record the candidates were raised *against*: which resident, and where it
 * is filed (#92, #94).
 *
 * Two fields rather than an id, because the pair's fate turns on both
 * barangays and only one of them is on the candidate. The subject's is the
 * record's own and is read off the row the caller has just written or locked,
 * never off the actor: a municipality-wide editor has no barangay, and §46's
 * audit row reads the record's for the same reason.
 */
export type DuplicateDecisionSubject = {
  readonly id: string;
  readonly barangayId: string;
};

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
 * **Whether a pair is decided or merely raised is the actor's scope's
 * question, and it is answered here rather than by the caller.** A clerk who
 * says "this is a different person" has said it about two records, and they are
 * only entitled to say it when their scope holds both. `settlesDuplicate` is
 * that rule and the whole of it:
 *
 * * **Both inside the actor's scope** → `NOT_DUPLICATE`, with the actor and
 *   the time. The pair is settled and detection will not raise it again.
 * * **The candidate outside it** → `PENDING`, with nobody's name on it, even
 *   though the clerk proceeded. Neither barangay solely owns such a pair,
 *   which is the reasoning §21.3 already gives for a municipal employee
 *   holding `org:duplicate:read` without `org:duplicate:review` — and it is
 *   what puts §7's story 18's cross-barangay duplicate in front of the reader
 *   who can act on it (#95's queue).
 *
 * A `ScopedRequestContext` and not the `BarangayScopedRequestContext` #92 took,
 * which is #94 widening the callers rather than the rule. A registration is
 * always filed in the actor's own barangay and a barangay clerk's edit reached
 * its record through `actorScoped`, so for them nothing changes: the subject is
 * theirs and the open question is the candidate. A **municipality-wide** editor
 * has no barangay to compare against and needs none — their scope holds every
 * barangay of the tenant, so it holds both records and their decisions are not
 * constrained by a barangay. One predicate answers all three.
 *
 * The **subject's** barangay is the record's own rather than the context's, for
 * the reason §46's audit row reads its barangay off the record: on the edit
 * path the actor may be municipality-wide and have no barangay at all, and the
 * pair is about where the two records are.
 *
 * The stored score, threshold and signals are the ones that were measured, not
 * the ones a reader would measure later: the weights are tunable (#98) and the
 * records themselves are editable, so an explanation recomputed on read would
 * quietly rewrite why the pair was raised.
 *
 * ## The pair may already have a row, and what happens then (#94)
 *
 * On the create path it cannot: the subject is a resident that did not exist a
 * moment ago. An **edit** reaches this with a subject that has history, and the
 * one row it can collide with is a pair still `PENDING` — anything decided was
 * excluded from the detection that produced these candidates
 * (`notAlreadyDecided`). So the conflict clause is what decides what a second
 * encounter with an unsettled pair means, and it says two different things:
 *
 * * **A pair this actor does not settle** is left exactly as it is. It is
 *   already `PENDING` in front of §44's reviewer, and re-stamping it would
 *   move its `created_at` ordering in #95's queue for a clerk who changed
 *   nothing about it.
 * * **A pair this actor does settle** is settled — `PENDING` becomes
 *   `NOT_DUPLICATE` with their id and the time. Anything else would be the
 *   dialog lying: §43 tells them in so many words that continuing records the
 *   two as different people and that they will not be warned again
 *   (`proceedingNotice`), and `settledByProceeding` is the same predicate this
 *   row is written from. The case is reachable exactly where #94's
 *   authorization case is — a municipality-wide editor meeting a cross-barangay
 *   pair a barangay clerk could only refer — which is the whole point of their
 *   scope holding both records.
 *
 * `setWhere` keeps it to that: a row already carrying somebody's judgement is
 * never overwritten, which would replace the first reviewer and the first time
 * with a later actor's. Unreachable today through detection, and written
 * anyway, because the constraint is about what the table may hold rather than
 * about what one query happens to return.
 *
 * **The stored explanation is not refreshed with it.** The score, the threshold
 * and the signals belong to the raise they were measured at, and a settlement
 * is not a re-raise; #98's weights and the records themselves both move, so
 * rewriting them here would quietly restate why a pair nobody re-judged had
 * been raised.
 *
 * **§46's entry for it is the resident's**, and not a second row against the
 * candidate. That is #92's shape rather than a gap: on the create path a
 * `NOT_DUPLICATE` written beside a new resident carries no audit row of its own
 * either, because the act being recorded is the write the clerk performed and
 * the pair is part of it. `reviewDuplicateCandidate` audits because it is a
 * *standalone* act on a candidate with no resident write to carry it (#95).
 *
 * **It is not a permission the actor lacks.** Every role §21.3 gives
 * `org:resident:update` it also gives `org:duplicate:review`, which is what
 * makes settling a queued pair through a correction the same authority as
 * settling it from the queue; `tests/unit/duplicate-authorization.test.ts`
 * pins the pairing, so a matrix change that broke it fails there rather than
 * here.
 *
 * Takes the transaction it is given and opens none: §84 puts the resident, its
 * audit row and its candidates in one transaction, and a repository that
 * opened its own would be the partial outcome that rules out
 * (CODING_STANDARDS 4.2, 4.3).
 */
export async function recordDuplicateDecisions(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  subject: DuplicateDecisionSubject,
  candidates: readonly PossibleDuplicate[],
): Promise<void> {
  if (candidates.length === 0) {
    return;
  }

  const decidedAt = new Date();
  // `./decision.ts` and not the comparison spelled here, because §43's dialog
  // words its proceed button off the same predicate: what the clerk is told
  // happened has to be what these rows record (#93).
  const settled = (candidate: PossibleDuplicate) =>
    settlesDuplicate(
      context.scope,
      subject.barangayId,
      candidate.resident.barangayId,
    );

  const row = (candidate: PossibleDuplicate) => ({
    municipalityId: context.municipalityId,
    ...duplicatePair(subject.id, candidate.resident.id),
    score: candidate.score,
    threshold: candidate.threshold,
    signals: candidate.signals,
    status: settled(candidate)
      ? DUPLICATE_CANDIDATE_NOT_DUPLICATE
      : DUPLICATE_CANDIDATE_PENDING,
    decidedBy: settled(candidate) ? context.actorId : null,
    decidedAt: settled(candidate) ? decidedAt : null,
  });

  const referred = candidates.filter((candidate) => !settled(candidate));
  const decided = candidates.filter(settled);

  // Two statements because the two halves conflict differently, and a single
  // clause would have to reach into `excluded` to tell them apart — which is
  // the same rule written in SQL that `settlesDuplicate` already answers in
  // TypeScript. Each `on conflict` says its own half's rule.
  if (referred.length > 0) {
    await tx
      .insert(duplicateCandidates)
      .values(referred.map(row))
      .onConflictDoNothing({ target: PAIR_IDENTITY });
  }

  if (decided.length > 0) {
    await tx
      .insert(duplicateCandidates)
      .values(decided.map(row))
      .onConflictDoUpdate({
        target: PAIR_IDENTITY,
        set: {
          status: DUPLICATE_CANDIDATE_NOT_DUPLICATE,
          decidedBy: context.actorId,
          decidedAt,
        },
        setWhere: eq(duplicateCandidates.status, DUPLICATE_CANDIDATE_PENDING),
      });
  }
}

/**
 * The pair's identity as `on conflict` names it — the unique triple the table
 * declares, not a second statement of what a candidate is (`duplicatePair`).
 */
const PAIR_IDENTITY = [
  duplicateCandidates.municipalityId,
  duplicateCandidates.residentAId,
  duplicateCandidates.residentBId,
];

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

/**
 * §44's queue, and the row a decision is taken against (PRD §44, §61, §82;
 * #95).
 *
 * **The two readings of the queue are one predicate applied to the pair's
 * residents.** `duplicate_candidates` carries no `barangay_id` of its own and
 * should not: a candidate is about two records, which may be filed in two
 * different barangays, so there is no single unit the row belongs to and
 * `actorScoped` has nothing to narrow by. The scope is therefore expressed
 * over the joined residents, and the two readings §22.1 asks for fall out of
 * it directly:
 *
 * * A **municipality-wide** reader adds no barangay condition and sees every
 *   pending pair of the tenant — including the cross-barangay pair §7's story
 *   18 is about, which is the duplicate nobody inside either barangay can see
 *   and which #92 deliberately left `PENDING` for exactly this reader.
 * * A **barangay** actor sees a pair only when **both** of its records are
 *   theirs. Not either — a pair reaching outside their barangay is half a
 *   record they may not read, and a queue that showed it would be §73's
 *   minimization undone by a join. It is also the pair they are not the one to
 *   judge (`recordDuplicateDecisions` above says why).
 *
 * Neither reading comes from anything the client sends: there is no barangay
 * in `duplicateQueueQuery`, and the tenant is the hostname's (§14, §61,
 * CODING_STANDARDS 1.1, 1.2).
 */

/**
 * One side of a pair: §43's identifying details, which is what a reviewer
 * judges "is this the same person" from.
 *
 * The same `DuplicateCandidateResident` the registration dialog is drawn from,
 * imported rather than restated — §73's minimization was decided once, and a
 * queue that widened it would be the same records disclosed more fully to a
 * reader who is further from them than the clerk at the counter was.
 */
const residentA = alias(residents, "resident_a");
const residentB = alias(residents, "resident_b");
const barangayA = alias(barangays, "barangay_a");
const barangayB = alias(barangays, "barangay_b");

/**
 * The parameters are the *aliases* and not `typeof residents`: `alias()`
 * carries the new name in the table's type, so a parameter typed as the base
 * table refuses the alias it exists to take.
 */
function pairSide(
  resident: typeof residentA | typeof residentB,
  barangay: typeof barangayA | typeof barangayB,
) {
  return {
    id: resident.id,
    residentCode: resident.residentCode,
    firstName: resident.firstName,
    middleName: resident.middleName,
    lastName: resident.lastName,
    suffix: resident.suffix,
    dateOfBirth: resident.dateOfBirth,
    barangayId: resident.barangayId,
    barangayName: barangay.name,
  } as const;
}

const PAIR_COLUMNS = {
  id: duplicateCandidates.id,
  score: duplicateCandidates.score,
  threshold: duplicateCandidates.threshold,
  signals: duplicateCandidates.signals,
  detectedAt: duplicateCandidates.detectedAt,
  status: duplicateCandidates.status,
  residentA: pairSide(residentA, barangayA),
  residentB: pairSide(residentB, barangayB),
} as const;

/**
 * The join conditions, named because four of them are repeated between the
 * page and its count.
 *
 * Each resident is joined on **the municipality as well as the id**, although
 * the table's composite foreign keys already make the two agree: a join
 * condition is a query over a tenant-owned table, and one written without the
 * tenant is the one that leaks the day the constraint is relaxed (§61,
 * CODING_STANDARDS 1.2). Inner, because a candidate whose residents do not
 * exist is a row this table cannot hold.
 */
const RESIDENT_A_JOIN = and(
  eq(residentA.municipalityId, duplicateCandidates.municipalityId),
  eq(residentA.id, duplicateCandidates.residentAId),
)!;
const RESIDENT_B_JOIN = and(
  eq(residentB.municipalityId, duplicateCandidates.municipalityId),
  eq(residentB.id, duplicateCandidates.residentBId),
)!;

/**
 * A candidate as §44's queue shows it: the pair, the score it was raised at,
 * the threshold it was measured against and the reasons it matched.
 *
 * `detectedAt` and not `createdAt`: what a reviewer working a backlog wants to
 * know is when the pair was *raised*, which for a candidate re-detected since
 * is not when its row was written.
 *
 * `status` travels although the queue only ever lists `PENDING` rows, because
 * the same shape is what a decision is computed from — and the decision's
 * whole refusal is "this one has already been decided".
 */
export type DuplicateCandidatePair = {
  readonly id: string;
  readonly score: number;
  readonly threshold: number;
  readonly signals: readonly DuplicateSignalMatch[];
  readonly detectedAt: Date;
  readonly status: DuplicateCandidateStatus;
  readonly residentA: DuplicateCandidateResident;
  readonly residentB: DuplicateCandidateResident;
};

/** One page of the queue, plus how many pending candidates the reader's scope
 * actually reaches and the window the query used (§82). */
export type DuplicateCandidatePage = {
  readonly candidates: readonly DuplicateCandidatePair[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
};

/**
 * The scope, as the predicate over the pair's residents — see the section
 * comment above for why it is here rather than in `actorScoped`.
 *
 * `undefined` for a municipality-wide scope, which composes into
 * `tenantOwned`'s conjunction as *no further condition*: the tenant predicate
 * is still applied and is still the boundary. There is no third branch,
 * because an absent scope was refused at the route boundary and cannot reach
 * a query to silently match everything (CODING_STANDARDS 1.4).
 */
/**
 * "Both of these records are still in the register" (§44, §47; #91, #97).
 *
 * Detection will not *raise* a pair against an archived, soft-deleted or
 * `MERGED` record (`findSimilarResidents` above states why), and this is the
 * same rule applied to a pair that was raised while both were in circulation
 * and has since been overtaken by one of them leaving it.
 *
 * It matters because the queue is a work list rather than a record of matching:
 * a reviewer asked to judge "are these one person" against a record the
 * registry has withdrawn is being asked for a decision nobody can act on — the
 * merge behind a `CONFIRMED_DUPLICATE` can never run against an archived
 * survivor (§53, #96) — and the withdrawn record's name, birth date and code
 * would sit on the card while it happened (§47, §73).
 *
 * It withdraws the pair rather than deciding it, which is the right shape:
 * restoring the record (§47's restore) puts the candidate back in front of
 * somebody, and nothing here has recorded a judgement nobody made.
 *
 * Applied to the read *and* to the lock, so the set a reviewer can see and the
 * set they can decide are the same set — a pair this predicate withholds is
 * refused by id exactly as one in another municipality is
 * (CODING_STANDARDS 7.2).
 */
function pairInCirculation(): SQL {
  /*
    `residentActive` and not `eq(resident.status, "ACTIVE")`, which is what
    stood here, for the reason `residentInCirculation` beside it exists (#91,
    #125). `residents_municipality_id_id_barangay_id_active_idx` is partial on
    exactly this clause, and it is an index-*only* scan only while PostgreSQL
    can prove the index's `WHERE` from the query's own — so the two have to be
    one fragment rather than two spellings that agree today.

    The rendering matters as much as the text: `eq()` binds the status as `$1`,
    and a `Param` is not something the implication proof can match against the
    index's `Const`. It survived on PostgreSQL's custom plan folding the value
    back in, which is a property of *when* the statement is planned rather than
    of the query — exactly the kind of thing that is true until a generic plan
    is chosen and then silently is not.
    `tests/unit/resident-circulation.test.ts` pins both halves.
  */
  const inCirculation = (resident: typeof residentA | typeof residentB) =>
    and(residentActive(resident.status), isNull(resident.deletedAt));

  return and(inCirculation(residentA), inCirculation(residentB))!;
}

function pairWithinScope(context: ScopedRequestContext): SQL | undefined {
  if (context.scope.kind === "MUNICIPALITY") {
    return undefined;
  }

  return and(
    eq(residentA.barangayId, context.scope.barangayId),
    eq(residentB.barangayId, context.scope.barangayId),
  );
}

/**
 * One page of §44's pending candidates, highest score first (§44, §82).
 *
 * **The order is the queue's whole argument for existing**, and it is the
 * query's rather than a sort applied to rows already fetched
 * (CODING_STANDARDS 4.7): a reviewer with an hour spends it on the pairs most
 * likely to be one person. The tie-break is the candidate's own id, which for
 * a UUID v7 is the order they were raised in — so two equally scored pairs
 * come back in the same order on every page of every request, which is what
 * stops a row from appearing twice across a page boundary or not at all.
 *
 * §82's ceiling is re-applied here rather than trusted from the boundary, as
 * every other paged read in this codebase re-applies its own: the ceiling is a
 * property of the query, so a caller that reached this function by another
 * road is bounded too.
 *
 * The count carries the **same** predicate and the same two resident joins,
 * because for a barangay actor the scope lives on those rows — and since #121
 * it is literally the same statement §48's figure is taken with
 * (`countCandidatesMatching`), so the card and the queue cannot disagree.
 *
 * **Both records have to be in circulation**, which is `pairInCirculation`
 * below and the same three-part predicate detection raises a pair under.
 */
export async function listDuplicateCandidates(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: DuplicateQueueQuery,
): Promise<DuplicateCandidatePage> {
  return listCandidatesWithStatus(context, db, query, DUPLICATE_CANDIDATE_PENDING);
}

/**
 * The consolidations that are still to do: the pairs a reviewer has confirmed
 * are one person and nobody has merged yet (§44, §53, §82; #96).
 *
 * **A second list rather than a status parameter on the first**, which is the
 * shape #95 argued for when it declined to put one on `DuplicateQueuePayload`:
 * "a parameter offering to list the settled ones would be a different screen
 * wearing this one's authorization". It is a different screen and it wears its
 * own — §21.3's `org:duplicate:merge`, which a barangay employee does not hold
 * and the review queue does not require — so the two reads are two functions
 * behind two authorizers rather than one read behind whichever of them a
 * caller reached it through.
 *
 * Everything else is the queue's, deliberately: the same pair columns, the
 * same joins, the same scope predicate over the pair's residents, the same
 * window and the same highest-score-first order. A confirmed pair is the same
 * work at a later stage, and a reader of both should not have to learn two
 * screens.
 *
 * `pairInCirculation` matters more here than it does on the queue, and it is
 * the reason a confirmed pair can leave this list: confirming is not merging,
 * so either record may be archived (§47) in the days between, and restoring it
 * (§47's restore) brings the work back. What does *not* come back is a pair
 * whose record a different merge absorbed first — a merged record has no
 * transition back to `ACTIVE` — which is why `mergeDuplicateCandidate` settles
 * such a pair as `MERGED` rather than leaving this predicate to hide it
 * (`markCandidatesNamingResidentMerged`).
 *
 * `lockDuplicateCandidate` applies the same predicate, which is what makes the
 * set an administrator can see and the set they can merge one set.
 */
export async function listDuplicateMerges(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: DuplicateQueueQuery,
): Promise<DuplicateCandidatePage> {
  return listCandidatesWithStatus(
    context,
    db,
    query,
    DUPLICATE_CANDIDATE_CONFIRMED_DUPLICATE,
  );
}

/**
 * The two lists above, as the one query they are.
 *
 * Private, and the status is a parameter of *this* function and of neither
 * public one: what a caller may list is the authorizer's question, answered by
 * which exported function the route reached, and a status a caller could name
 * would move that decision into a request body.
 */
async function listCandidatesWithStatus(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: DuplicateQueueQuery,
  status: DuplicateCandidateStatus,
): Promise<DuplicateCandidatePage> {
  return listCandidatesAtStatuses(context, db, query, [status]);
}

/**
 * §53's potential-duplicates report: the candidate pairs at whichever of §44's
 * states the reader asked for (§44, §53, §82; #130).
 *
 * **It reads this table and runs no detection, and that is the load-bearing
 * property rather than an implementation note.** `detectDuplicates` is a
 * *write* path: it files candidate rows inside the create/update transaction
 * (`./detection.ts`). A report that invoked it would cost a trigram scan per
 * row and would write to the register as a side effect of somebody reading a
 * page — so the report reads the rows detection already filed, through the
 * same predicate, columns and joins the review queue uses.
 * `tests/integration/reports-advanced.test.ts` proves it by
 * capturing the statements the read issues.
 *
 * **Why a status a caller may name is allowed here when the queue refuses
 * one.** `listCandidatesWithStatus` above is private and its two public
 * wrappers each fix a status, because #95 settled that "a parameter offering
 * to list the settled ones would be a different screen wearing this one's
 * authorization" — the review queue is behind `org:duplicate:review` and the
 * consolidation list behind `org:duplicate:merge`, and one read reachable at
 * either grant would disclose the second screen's rows to the first screen's
 * reader. **That argument is about two grants, and a report has one.** §53's
 * reports are all behind `org:report:read` whatever they show, so there is no
 * second authorization for a status parameter to escape into; what a status
 * chooses here is which slice of one already-authorized disclosure the reader
 * is looking at, which is what a report's parameters are *for*. The rows
 * disclosed are identical either way — `PAIR_COLUMNS`, already minimized to
 * §73's fields — so widening the status widens no field.
 *
 * Everything else is the queue's, deliberately and by reuse rather than by
 * imitation: `candidatesWithStatuses` is the same predicate, so the scope over
 * the pair's two residents and `pairInCirculation` apply here exactly as they
 * do there, and a barangay reader's report holds only pairs both of whose
 * records are in their barangay.
 *
 * The order is the queue's too — highest score first, candidate id as the
 * tie-break — because a report read to assign work wants the same first row a
 * reviewer would start on.
 */
export async function listDuplicateCandidatesByStatus(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: DuplicateQueueQuery,
  statuses: readonly DuplicateCandidateStatus[],
): Promise<DuplicateCandidatePage> {
  return listCandidatesAtStatuses(context, db, query, statuses);
}

/**
 * The page, over a set of statuses.
 *
 * One function for the queue, the consolidation list and §53's report, so all
 * three read one statement (#95, #96, #121, #130).
 */
async function listCandidatesAtStatuses(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: DuplicateQueueQuery,
  statuses: readonly DuplicateCandidateStatus[],
): Promise<DuplicateCandidatePage> {
  const where = candidatesWithStatuses(context, statuses);
  const limit = Math.min(query.limit, MAX_DUPLICATE_QUEUE_PAGE_SIZE);

  const [rows, counted] = await Promise.all([
    db
      .select(PAIR_COLUMNS)
      .from(duplicateCandidates)
      .innerJoin(residentA, RESIDENT_A_JOIN)
      .innerJoin(residentB, RESIDENT_B_JOIN)
      .innerJoin(barangayA, eq(barangayA.id, residentA.barangayId))
      .innerJoin(barangayB, eq(barangayB.id, residentB.barangayId))
      .where(where)
      .orderBy(desc(duplicateCandidates.score), asc(duplicateCandidates.id))
      .limit(limit)
      .offset(query.offset),
    countCandidatesMatching(db, where),
  ]);

  return {
    candidates: rows.map(duplicateCandidatePair),
    total: counted,
    limit,
    offset: query.offset,
  };
}

/**
 * §48's "Potential duplicates": how many pairs are still waiting on somebody's
 * judgement (§44, §48, §82; #121).
 *
 * **The figure the review queue's own total is**, and that is the whole reason
 * this is here rather than in `@/modules/dashboard` with the registry's
 * figures. A candidate carries no `barangay_id` — it is about two records that
 * may be in two barangays — so "the pairs this reader reaches" is
 * `pairWithinScope` over two joined resident rows, and "still awaiting a
 * decision" is `PENDING` *plus* `pairInCirculation`: a pair one of whose
 * records has since been archived, soft-deleted or merged is off the queue
 * (§44, §47) and is not work anybody is waiting to do. A count written beside
 * the dashboard's would be a second reading of both, and the day they drifted
 * the card would say seven and the queue would show six.
 *
 * It cannot drift, because it is the queue's own total: `candidatesWithStatus`
 * is the predicate `listDuplicateCandidates` builds its page from, and
 * `countCandidatesMatching` is the query it counts that page's total with.
 * Neither the condition nor the statement is written twice.
 *
 * **`count(*)` and not a page fetched and measured** (CODING_STANDARDS 4.7).
 *
 * A separate function from the page rather than `listDuplicateCandidates(…).total`,
 * for the reason the widget exists: a figure that fetched twenty candidate rows
 * with four joins to render one integer would pull a reviewer's whole backlog
 * through the process on every dashboard load, and hand this caller pair
 * details the card never shows (§73).
 *
 * **The two resident joins are the cost of this figure, and #125 measured
 * what could and could not be done about them** (#124's second finding).
 *
 * They cannot be removed. A candidate carries neither resident's lifecycle nor
 * their barangay, and putting them there would buy a cheaper count at the
 * price of a denormalisation that §47's archive, §47's restore, §53's merge
 * and every barangay transfer would each have to maintain — which is the
 * drift this function was written to be incapable of. The join is what makes
 * the card and the queue the same predicate.
 *
 * What could be done is making both sides index-only.
 * `residents_municipality_id_id_barangay_id_active_idx` is partial on exactly
 * `pairInCirculation` and carries the barangay `pairWithinScope` asks for, so
 * the pair-to-resident lookup is answered from the tenant's own entries:
 * `Heap Fetches: 0`, 60 buffers against 176 for a municipal reader and 58
 * against 168 for a barangay one. Before it the planner reached
 * `residents_pkey`, which leads with `id` and is therefore not narrowed by the
 * tenant at all — the municipality, the status and `deleted_at` were all heap
 * filters over a deployment-wide index.
 *
 * **What stays is that the count still reads the tenant's register, and that
 * is the cheaper plan rather than an unfixed one.** At the backlog measured
 * the planner merge-joins, which walks the register's entries once per side
 * and stops at the last pair; driving it from the backlog instead — the
 * nested loop #124 wondered about — costs a B-tree descent per pending pair
 * and was measured at 1,358 buffers against the merge's 60. A pass over a
 * compact partial index is cheaper than one descent per pair past roughly
 * twenty of them, so the shape that scales with the backlog is the *more*
 * expensive of the two here. The planner picks between them on the ratio, both
 * are correct, and `docs/runbooks/scale-proof.md` records the plans.
 */
export async function countPendingDuplicateCandidates(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<number> {
  return countCandidatesMatching(
    db,
    candidatesWithStatus(context, DUPLICATE_CANDIDATE_PENDING),
  );
}

/**
 * *Which* candidates a reader reaches at a given stage — the tenant, the
 * status, both records still in the register, and the pair inside this actor's
 * scope.
 *
 * One function so the queue's page, the queue's total and §48's figure are one
 * predicate rather than three that agree today (#95, #96, #121). It takes the
 * status as a parameter for `listCandidatesWithStatus`'s reason and with the
 * same bound: it is private, so what a caller may reach is still settled by
 * which exported function the route called.
 */
function candidatesWithStatus(
  context: ScopedRequestContext,
  status: DuplicateCandidateStatus,
): SQL {
  return candidatesWithStatuses(context, [status]);
}

/**
 * The same predicate over a *set* of statuses, which is what §53's report asks
 * for (#130).
 *
 * **One status still renders as `=` and not as `in ($1)`**, and that is
 * deliberate rather than an optimisation: #121 and #125 measured the plans
 * `countPendingDuplicateCandidates` reaches and `docs/runbooks/scale-proof.md`
 * records them, and those measurements are of a statement with an equality in
 * it. Rendering the single-status case identically means the report is an
 * addition rather than a change — the queue, its total and §48's figure issue
 * the byte-for-byte statement they issued before this function existed.
 *
 * An empty set would be a caller asking for nothing, which `inArray` answers
 * with a never-true predicate — the honest reading, and the one the report's
 * own contract makes unreachable anyway by defaulting its status parameter.
 */
function candidatesWithStatuses(
  context: ScopedRequestContext,
  statuses: readonly DuplicateCandidateStatus[],
): SQL {
  const [only] = statuses;

  return tenantOwned(
    context,
    duplicateCandidates,
    statuses.length === 1
      ? eq(duplicateCandidates.status, only!)
      : inArray(duplicateCandidates.status, [...statuses]),
    pairInCirculation(),
    pairWithinScope(context),
  );
}

/**
 * How many candidates a predicate matches — the queue's total, and §48's
 * figure, as the one statement they are (#95, #121).
 *
 * The two resident joins and no others, which is the part worth writing down
 * once. They are not decoration: `pairInCirculation` and `pairWithinScope` are
 * both predicates over those rows, so a count taken without them would tell a
 * reviewer their queue holds pairs they cannot see. The two *barangay* joins
 * the page makes are deliberately absent — they supply names for cards and
 * narrow nothing, so counting through them would be work with no effect on the
 * answer.
 */
async function countCandidatesMatching(
  db: SchemaDatabase,
  where: SQL,
): Promise<number> {
  const [counted] = await db
    .select({ total: count() })
    .from(duplicateCandidates)
    .innerJoin(residentA, RESIDENT_A_JOIN)
    .innerJoin(residentB, RESIDENT_B_JOIN)
    .where(where);

  return Number(counted?.total ?? 0);
}

/**
 * The stored row as the queue's shape, with the explanation parsed rather than
 * asserted.
 *
 * `signals` is `jsonb` and therefore `unknown` on the way back;
 * `duplicateSignalMatches` is where this build says what it will accept and
 * why a row it cannot read reads as a candidate with no reasons rather than as
 * a queue that will not open (`./contract.ts`).
 */
function duplicateCandidatePair(row: {
  id: string;
  score: number;
  threshold: number;
  signals: unknown;
  detectedAt: Date;
  status: DuplicateCandidateStatus;
  residentA: DuplicateCandidateResident;
  residentB: DuplicateCandidateResident;
}): DuplicateCandidatePair {
  return { ...row, signals: duplicateSignalMatches.parse(row.signals) };
}

/**
 * One candidate by id, with the row's write lock held until the caller's
 * transaction ends (§44, §84).
 *
 * `null` covers four cases at once and deliberately does not separate them —
 * an id that names nothing, one naming another municipality's candidate, one
 * whose pair reaches outside this actor's barangay, and one whose pair names a
 * record that has left the register (`pairInCirculation`). The caller reports
 * the lot as §85's `NOT_FOUND`, so a reviewer cannot learn from a refusal that
 * a candidate exists somewhere they cannot reach (§15,
 * CODING_STANDARDS 7.2).
 *
 * **No status condition**, which is what makes the decision's refusals honest:
 * a candidate that has already been decided is found and then refused as a
 * `CONFLICT`, rather than being indistinguishable from one that does not
 * exist. The reviewer is looking at a queue this row was on a moment ago;
 * telling them somebody else got there first discloses nothing.
 *
 * The lock is what makes two reviewers deciding the same pair produce one
 * decision and one `CONFLICT` rather than two audit rows claiming the same
 * transition: the second reads the row after the first committed, because it
 * waited for it.
 *
 * `of: duplicateCandidates` and not a bare `for("update")`: without it the
 * lock would cover every table in the statement, so deciding a candidate would
 * take write locks on two residents and two barangays — blocking an unrelated
 * edit, and serialising two decisions in one barangay on the barangay.
 *
 * It must be called inside a transaction; outside one the statement commits on
 * its own and the lock is released before the update that depends on it.
 */
export async function lockDuplicateCandidate(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  id: string,
): Promise<DuplicateCandidatePair | null> {
  const [row] = await candidateById(context, tx, id).for("update", {
    of: duplicateCandidates,
  });

  return row === undefined ? null : duplicateCandidatePair(row);
}

/**
 * The same candidate, read rather than locked — what a screen is drawn from
 * before anybody presses anything (#96).
 *
 * The lock's query and not a second one, so the set a merge screen opens for
 * and the set a merge can be taken against cannot drift apart: `null` here is
 * the same four cases it is there — an id naming nothing, another
 * municipality's candidate, a pair reaching outside this actor's barangay, and
 * a pair one of whose records has left the register — and the caller reports
 * all of them as §85's `NOT_FOUND` (§15, §79, CODING_STANDARDS 7.2).
 *
 * **No status condition**, for `lockDuplicateCandidate`'s reason: which
 * candidates a caller may *reach* is the scope's answer, and whether this one
 * is in a state a merge applies to belongs to the merge (`mergeDuplicateCandidate`
 * refuses it and says which state it is in).
 */
export async function findDuplicateCandidateById(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<DuplicateCandidatePair | null> {
  const [row] = await candidateById(context, db, id);

  return row === undefined ? null : duplicateCandidatePair(row);
}

/**
 * The one scoped lookup of a candidate by id, shared by the read and the
 * locked read — `residentById`'s shape, for its reason.
 */
function candidateById(context: ScopedRequestContext, db: SchemaDatabase, id: string) {
  return db
    .select(PAIR_COLUMNS)
    .from(duplicateCandidates)
    .innerJoin(residentA, RESIDENT_A_JOIN)
    .innerJoin(residentB, RESIDENT_B_JOIN)
    .innerJoin(barangayA, eq(barangayA.id, residentA.barangayId))
    .innerJoin(barangayB, eq(barangayB.id, residentB.barangayId))
    .where(
      tenantOwned(
        context,
        duplicateCandidates,
        eq(duplicateCandidates.id, id),
        pairInCirculation(),
        pairWithinScope(context),
      ),
    );
}

/**
 * Whether a candidate is still waiting for a judgement (§44).
 *
 * Here rather than at the call site because `PENDING` is the schema's
 * vocabulary, and this module keeps the enum's spelling inside the one file
 * that already imports the schema — `tests/unit/tenant-repository-contract.test.ts`
 * pins that boundary, and the reason it is worth pinning is that a status
 * compared as a string literal somewhere else is the comparison that survives
 * the value being renamed.
 */
export function isPendingDuplicateCandidate(candidate: DuplicateCandidatePair): boolean {
  return candidate.status === DUPLICATE_CANDIDATE_PENDING;
}

/**
 * Whether a candidate is one a merge may be performed against (§44, §53; #96).
 *
 * `CONFIRMED_DUPLICATE` and nothing else, which is the acceptance criterion
 * "only a candidate already confirmed as a duplicate can be merged" — and the
 * three states it excludes each exclude themselves for their own reason. A
 * `PENDING` pair has not been judged, and merging it would collapse two people
 * into one on the strength of a score; a `NOT_DUPLICATE` pair has been judged
 * the other way, and merging it would overrule a reviewer without recording
 * that anybody did; a `MERGED` one has already been consolidated, and a second
 * merge would be the transaction running twice.
 *
 * Here rather than at the call site for `isPendingDuplicateCandidate`'s
 * reason: the enum's spelling stays inside the one file that already imports
 * the schema, so the comparison cannot survive the value being renamed.
 */
export function isConfirmedDuplicateCandidate(candidate: DuplicateCandidatePair): boolean {
  return candidate.status === DUPLICATE_CANDIDATE_CONFIRMED_DUPLICATE;
}

/**
 * Writes §44's judgement against a locked candidate: the decision, the
 * reviewer and the time (§44, §46).
 *
 * All three together and never one without the others, which is what
 * `decided_by` and `decided_at` being written here rather than defaulted is
 * about: a decision with nobody's name on it is not one.
 *
 * The tenant predicate is on the update as well as on the read that preceded
 * it. The row was already established to be this tenant's by the lock, so this
 * is belt and braces — and it is the belt this codebase puts on every
 * tenant-owned statement rather than on the ones that looked like they needed
 * it (§61, CODING_STANDARDS 1.2).
 *
 * Takes the transaction it is given and opens none: §84 puts the decision and
 * its audit row in one (CODING_STANDARDS 4.2, 4.3).
 *
 * The parameter is `DuplicateCandidateDecided` — §44's four states less the
 * one a candidate is *raised* in — rather than `DuplicateDecision`, which is
 * §44's two *judgements* (#96). The wider type is the honest one because there
 * are two writers and they write different values: `reviewDuplicateCandidate`
 * records what a reviewer judged, and `mergeDuplicateCandidate` records
 * `MERGED`, which no reviewer may assert and which is reached only by
 * performing the merge (`review-contract.ts` argues that exclusion). Narrowing
 * this to the reviewer's pair would have made the merge write the column by
 * some second road, which is exactly what this function exists to be the only
 * one of. `PENDING` stays out: a settled row does not go back.
 */
export async function markDuplicateCandidateDecided(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  candidateId: string,
  decision: DuplicateCandidateDecided,
): Promise<DuplicateCandidate> {
  const [row] = await tx
    .update(duplicateCandidates)
    .set({
      status: decision,
      decidedBy: context.actorId,
      decidedAt: new Date(),
    })
    .where(tenantOwned(context, duplicateCandidates, eq(duplicateCandidates.id, candidateId)))
    .returning();

  // The row was locked by the caller inside this transaction, so the update
  // matches it; the assertion narrows the array type rather than assuming
  // anything about the database.
  return row!;
}

/**
 * Settles every *other* undecided candidate that names the record a merge has
 * just absorbed (§44, §53; #96).
 *
 * **A pair naming a merged-away record is work nobody can do.** Both lists
 * withhold it — `pairInCirculation` drops a pair whose record has left the
 * register — so left alone it does not sit in front of a reviewer; it sits
 * *nowhere*, and re-detection will never raise it again because
 * `notAlreadyDecided` looks only at the status. Meanwhile the question it was
 * raised about is still open, about the survivor. Marking it `MERGED` is the
 * honest close: the record this pair was about has been consolidated, and the
 * pair is resolved by that consolidation rather than by a judgement nobody
 * made.
 *
 * **Both undecided states, not only `PENDING`.** A `CONFIRMED_DUPLICATE` pair
 * naming the absorbed record is the worse of the two dead ends, because it is
 * a merge somebody has already been told to do: it vanishes from
 * `listDuplicateMerges`, `lockDuplicateCandidate` refuses it, and no path puts
 * it back. `NOT_DUPLICATE` and `MERGED` are left alone, and that is the
 * distinction — they are settled, so there is nothing here to settle, and
 * touching them would overwrite a reviewer's name and time with this actor's.
 *
 * **It is not re-pointed at the survivor**, which is the obvious alternative
 * and the wrong one. A candidate carries a score, a threshold and the reasons
 * §42 recorded for *these two records*; moving it onto the survivor would
 * publish an explanation that was never measured against the row it now names,
 * and it could collide with a real candidate over the same two residents that
 * the unique pair constraint already holds. Detection raises the honest pair —
 * survivor against the third record — the next time either is registered or
 * corrected, with a score that was actually taken.
 *
 * **The predicate is `tenantOwned` and not `pairWithinScope`, and that is the
 * consequential line.** The pairs being closed here include ones this actor
 * cannot see: a cross-barangay pair naming the absorbed record is exactly the
 * candidate a barangay administrator's queue withholds, and leaving it behind
 * because the actor who merged could not read it is how the queue ends up
 * holding a pair pointing at a record no list will show. What the actor's
 * scope decided was whether they could merge these two records at all, and
 * that was decided on the candidate they named (`lockDuplicateCandidate`).
 *
 * `ne(id, ...)` excludes the merge's own candidate, which the caller has
 * already settled with `MERGED` and its own reviewer and time — without it this
 * statement would overwrite `decided_at` with a second value for the same
 * transition. It is the merge's transaction either way, so both rows commit
 * together or neither does (§84).
 *
 * **No lock is taken here and none is needed**, which is not the reasoning
 * `lockPair` applies to the two residents. This is a single `UPDATE`, so
 * PostgreSQL takes and releases the row locks itself in one statement; there
 * is no read this write depends on, so there is nothing to serialise against.
 * Two merges reaching the same third candidate at once produce one update and
 * one that matches nothing, which is the right outcome — the second's `where`
 * no longer sees a `PENDING` or `CONFIRMED_DUPLICATE` row — and the candidate
 * is reported by exactly the merge that closed it.
 *
 * Returns the ids it closed, so §46's entry can name them: the actor is
 * accountable for candidates leaving the register, including the ones their
 * merge closed as a consequence rather than as its subject.
 */
export async function markCandidatesNamingResidentMerged(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  residentId: string,
  mergedCandidateId: string,
): Promise<string[]> {
  const closed = await tx
    .update(duplicateCandidates)
    .set({
      status: DUPLICATE_CANDIDATE_MERGED,
      decidedBy: context.actorId,
      decidedAt: new Date(),
    })
    .where(
      tenantOwned(
        context,
        duplicateCandidates,
        or(
          eq(duplicateCandidates.status, DUPLICATE_CANDIDATE_PENDING),
          eq(duplicateCandidates.status, DUPLICATE_CANDIDATE_CONFIRMED_DUPLICATE),
        ),
        ne(duplicateCandidates.id, mergedCandidateId),
        or(
          eq(duplicateCandidates.residentAId, residentId),
          eq(duplicateCandidates.residentBId, residentId),
        ),
      ),
    )
    .returning({ id: duplicateCandidates.id });

  return closed.map((row) => row.id);
}

/**
 * Settles the candidate a merge was performed against (§44, §53; #96).
 *
 * A named function rather than `MERGED` written at the call site, for the
 * reason `isPendingDuplicateCandidate` gives: the enum's spelling stays inside
 * the one file that already imports the schema. `./merge.ts` names the act and
 * this file names the value, so a status renamed in the schema is a compile
 * error here rather than a string that still compiles and no longer matches.
 */
export async function markDuplicateCandidateMerged(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  candidateId: string,
): Promise<DuplicateCandidate> {
  return markDuplicateCandidateDecided(
    context,
    tx,
    candidateId,
    DUPLICATE_CANDIDATE_MERGED,
  );
}
