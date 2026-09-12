/**
 * The identity of a duplicate candidate: the two residents it is about, in the
 * one order the table stores them (PRD §44; #92).
 *
 * Pure and tiny on purpose. `duplicate_candidates` enforces
 * `resident_a_id < resident_b_id` with a `CHECK` and makes the ordered triple
 * unique per municipality, so the pair is the row's identity and cannot be
 * recorded twice in two directions. This is the one place the ordering is
 * *applied*, and it is separate from `./scoring.ts` so the repository can
 * build a predicate from it without importing the scorer.
 *
 * Direction-independence is the property that matters and is what
 * `tests/unit/duplicate-scoring.test.ts` asserts: detection reaches the same
 * two people from either end — registering B finds A today, re-detecting A
 * finds B tomorrow — and a pair whose identity depended on which end it was
 * built from would hold two contradictory decisions about one question.
 */

/** The two residents of a candidate, canonically ordered. */
export type DuplicatePair = {
  readonly residentAId: string;
  readonly residentBId: string;
};

/**
 * The pair two resident ids form, whichever order they arrive in.
 *
 * Plain string comparison, which is the same ordering PostgreSQL's `uuid` type
 * uses for the `CHECK` constraint: both compare the canonical lowercase
 * hyphenated text a UUID v7 is generated and stored as, so the constraint and
 * this function cannot disagree about which of the two is smaller.
 */
export function duplicatePair(one: string, other: string): DuplicatePair {
  return one < other
    ? { residentAId: one, residentBId: other }
    : { residentAId: other, residentBId: one };
}
