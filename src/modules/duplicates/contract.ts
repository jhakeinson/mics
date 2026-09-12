import { z } from "zod";

/**
 * What duplicate detection puts on the wire, and the one thing a caller sends
 * back about it (PRD §42, §43, §45; #92).
 *
 * Pure, and free of the database, of drizzle and of the OpenFeature SDK: the
 * duplicate dialog (#93) and the review queue (#95) are `"use client"` code
 * that has to name these types, and a barrel import would pull the `pg` driver
 * into the browser bundle (CODING_STANDARDS 6.6). It imports zod and nothing
 * else, exactly as `@/modules/residents/contract` does.
 *
 * The vocabulary is §42's and §44's — *signal*, *score*, *candidate*,
 * *pending* — rather than words invented here (CODING_STANDARDS 9.3).
 */

/**
 * §42's signals, as the closed set of reasons a match can be explained by.
 *
 * A tuple rather than free strings, because the reasons are what a clerk
 * reads: an unknown value reaching the dialog is a match with no explanation,
 * which is precisely what §42's "explain the reasons for a match" rules out.
 * It also closes the weight table in `./configuration.ts` — a signal with no
 * weight, or a weight for no signal, is a compile error there.
 *
 * §42 names its strong signals as the normalized full name, the date of birth
 * and the barangay; the first two appear here as **two entries each**, and
 * that is the one place this set departs from §42's list. The reason is
 * §7's story 3: "the name is an exact match" and "the name is very similar"
 * are different things to tell a clerk, and collapsing them into one signal
 * with a variable contribution would leave the dialog printing a percentage
 * where a sentence belongs. The tiers are mutually exclusive — at most one of
 * each pair fires.
 */
export const DUPLICATE_SIGNALS = [
  /** The two normalized names are the same string (ADR-0007). */
  "NAME_EXACT",
  /** They are not, but they are close enough by trigram similarity. */
  "NAME_SIMILAR",
  /** The same calendar date of birth. */
  "DATE_OF_BIRTH_EXACT",
  /**
   * Not the same date, but one is the other with two digits swapped — the
   * transcription error §41's "duplicate prevention" is most often actually
   * about, and the one #92 names explicitly.
   */
  "DATE_OF_BIRTH_TRANSPOSED",
  /** The same barangay — §42's third strong signal, and a signal only. */
  "BARANGAY",
  /** §42's supporting signals, in the order §42 lists them. */
  "SEX",
  "ADDRESS",
  "HOUSE_NUMBER",
  "PUROK_SITIO",
  "MOBILE_NUMBER",
  "MIDDLE_NAME",
] as const;

export type DuplicateSignal = (typeof DUPLICATE_SIGNALS)[number];

/**
 * A value per signal, built from the closed set above (#98).
 *
 * Four callers build one — the weights a municipality resolved, the weights it
 * is scored by, the ceiling a threshold is bounded against, and the payload a
 * surface draws — and each of them would otherwise be an
 * `Object.fromEntries(...)` the compiler can only be told to trust. Here it is
 * asserted once, against the tuple that defines the keys.
 */
export function signalRecord<Value>(
  of: (signal: DuplicateSignal) => Value,
): Record<DuplicateSignal, Value> {
  return Object.fromEntries(DUPLICATE_SIGNALS.map((signal) => [signal, of(signal)])) as Record<
    DuplicateSignal,
    Value
  >;
}

/**
 * One reason a pair matched, and what it was worth.
 *
 * The contribution travels beside the signal rather than being looked up from
 * the weight table by a reader, because the weights are tunable (#98) and a
 * stored candidate's explanation has to survive them moving — see the
 * `signals` column in `@/db/schema/duplicate-candidates`.
 */
export type DuplicateSignalMatch = {
  readonly signal: DuplicateSignal;
  readonly contribution: number;
};

/**
 * §43's identifying details of a record a registration might be a duplicate
 * of — the whole of what the dialog draws.
 *
 * §43's mock-up is the list: the name, the date of birth, the barangay and the
 * existing record's resident code. `id` is here too because §7's story 5 opens
 * that record, and the link needs one.
 *
 * **Nothing else.** There is no mobile number, no email and no address,
 * although detection scored against all three: §73's data minimization applies
 * to a warning as much as to a list, and a clerk judging "is this the same
 * person" is answering §43's question from §43's fields. The reasons travel
 * instead, which is what story 3 asks for — "the address matches" is the fact
 * that helps them, and the address itself is not.
 */
export type DuplicateCandidateResident = {
  readonly id: string;
  readonly residentCode: string;
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
  readonly suffix: string | null;
  readonly dateOfBirth: string;
  readonly barangayId: string;
  readonly barangayName: string;
};

/**
 * A record the registration may already be, with the score and the reasons.
 *
 * **The details are the same whichever barangay the record is in**, and that
 * is a decision rather than an omission (§42, §7's story 18; #92). Detection
 * is bounded to the municipality because §42 makes the barangay a *signal* and
 * not a filter, so a registration can match a resident the clerk has no
 * `org:resident:read` scope over. Redacting such a candidate would produce a
 * warning nobody can act on: the clerk could neither judge it nor proceed
 * honestly. What is withheld instead is the *decision* — proceeding past a
 * pair that reaches outside the actor's own barangay leaves it `PENDING` for
 * §44's review rather than recording a judgement the actor is not the one to
 * make (see `recordDuplicateDecisions` in `./repository.ts`).
 */
export type PossibleDuplicate = {
  readonly resident: DuplicateCandidateResident;
  readonly score: number;
  readonly threshold: number;
  readonly signals: readonly DuplicateSignalMatch[];
};

/**
 * How many candidates one detection may *raise*, after scoring.
 *
 * A dialog listing forty possible duplicates is not a dialog anybody reads —
 * §43 draws one existing record, and a clerk who is shown the closest handful
 * can act while one who is shown everything cannot. Applied to the scored
 * list, so what it drops is the lowest-scoring candidates: the ones §42 is
 * least confident about.
 *
 * It is **not** the bound the query fetches by, and the two must not be
 * collapsed into one. The query can only order by name similarity, which is a
 * different quantity from the score — an exact name with a transposed birth
 * date outscores a closer name that agrees on nothing else, and cutting the
 * fetch at ten by similarity would drop it before it was ever weighed.
 * `DUPLICATE_CANDIDATE_FETCH_LIMIT` is the query's bound and is deliberately
 * wider.
 */
export const MAX_DUPLICATE_CANDIDATES = 10;

/**
 * How many rows the retrieval query fetches to score.
 *
 * A bound rather than none, because a common Philippine surname in a
 * municipality §82 sizes at hundreds of thousands of residents is similar to a
 * great many rows, and scoring all of them in application code is unbounded
 * work inside the write transaction. Wide enough that the reordering scoring
 * does — see above — happens over the rows that could plausibly win rather
 * than over a list already cut to the answer's size.
 *
 * The rows are taken by descending name similarity, which is the only ordering
 * the query has and the right one: no combination of §42's other signals can
 * reach the threshold without a name signal (`./configuration.ts`), so a row
 * this cuts off is one whose name was further away than fifty others' — and
 * there is no score it could have reached from there.
 */
export const DUPLICATE_CANDIDATE_FETCH_LIMIT = 50;

/**
 * §45's "User Confirms", as the only thing a caller sends about duplicates:
 * the candidates they were shown and judged to be other people (§7's story 4).
 *
 * **Ids the caller names are not trusted and cannot widen anything.** They are
 * intersected with the candidates detection finds on this submission, so an id
 * naming another municipality's resident, a record that no longer matches, or
 * nothing at all takes no part in the answer (§14, §80,
 * CODING_STANDARDS 1.1, 2.1). What they can do is exactly one thing: dismiss a
 * warning the clerk actually saw.
 *
 * Echoing them back rather than sending a bare `confirmed: true` is what
 * closes the window between the two submissions. A colleague one desk over can
 * register a matching resident while the dialog is open; a blanket
 * confirmation would save past a candidate nobody was ever shown, which is the
 * warning silently not happening. An unacknowledged candidate re-raises the
 * dialog instead.
 *
 * Defaulted rather than required, so the first submission — and every
 * submission from a caller that knows nothing about duplicates — is the
 * ordinary registration body it has always been.
 */
export const duplicateConfirmation = z.object({
  acknowledgedDuplicates: z
    .array(z.uuid())
    .max(MAX_DUPLICATE_CANDIDATES)
    .default([]),
});

export type DuplicateConfirmation = z.infer<typeof duplicateConfirmation>;

/**
 * §42's stored explanation, read back (§44; #95).
 *
 * The signals are written as `jsonb` so the set can be tuned without a
 * migration, which means a reader gets `unknown` back and has to say what it
 * will accept. This is that statement, and it is a *parse* rather than a cast
 * for the reason the column exists: the explanation outlives the weights (#98)
 * and the signal set itself, so a row raised by an earlier build can hold a
 * signal this one no longer declares — and an unchecked cast would put it on
 * screen as a match with no reason, which is exactly what
 * `DUPLICATE_SIGNALS` being closed is meant to rule out.
 *
 * `.catch([])` over the array rather than a refusal: a stored explanation this
 * build cannot read is a candidate with no reasons, not a queue that cannot be
 * opened. The score and the threshold are stored in their own columns and
 * still travel, so the reviewer keeps the number even in the case this drops
 * the sentence.
 */
export const duplicateSignalMatches = z
  .array(
    z.object({
      signal: z.enum(DUPLICATE_SIGNALS),
      // `int()`, because the weights are whole numbers by construction: the
      // score is their sum and exact integer arithmetic is what makes a
      // contribution checkable against the table that declared it
      // (`./configuration.ts`).
      contribution: z.number().int(),
    }),
  )
  .catch([]);
