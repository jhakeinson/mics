import { calendarDaysBefore } from "@/modules/residents/calendar";

/**
 * When §53's data-quality report calls a date of birth *suspect* (PRD §39,
 * §40, §41, §53, §78; #130).
 *
 * **"Missing" has to mean "suspect" here, and that is a fact about the schema
 * rather than a softening of the requirement.** `residents.date_of_birth` is
 * `notNull`, so a date of birth can never literally be absent — which is
 * exactly why §48's three age-group figures sum to the municipality's total
 * with nothing left over (`countResidentsByAgeGroup`). A report looking for
 * records to correct therefore cannot look for nothing; it has to look for
 * values that are *there* and cannot be right.
 *
 * **The rule is fixed here, stated on the report, and deliberately not a
 * judgement.** This is the opposite of §42's duplicate detection: that
 * machinery proposes that two records *might* be one person and hands the
 * question to a reviewer, with a score and a threshold behind it (ADR-0006,
 * ADR-0007). Nothing of the kind belongs here. A clerk asked "why is this row
 * on my list" must be able to be answered in one sentence, and the sentence
 * must be the same one tomorrow — so the three reasons below are exhaustive,
 * each is a plain comparison, and the report prints them
 * (`src/app/reports/data-quality-issues/quality-table.tsx`). A similarity
 * score would have made the work list unpredictable and the correction
 * unarguable.
 *
 * **It flags for review; it never decides.** People really are born on 1
 * January, and the report says so where a reader can see it. A row here is
 * "somebody should look at this", which is what §41 asks of a data-quality
 * surface, and the cost of a false positive is one glance.
 *
 * **One rule, two readers.** This file is the rule and it is pure; the SQL
 * that counts it (`residentsWithSuspectDateOfBirth` in `./repository.ts`) is
 * built from this same `SuspectDateOfBirthRule` value rather than from a
 * second set of literals — which is the arrangement `residentsInCirculation`
 * has with `tests/unit/resident-circulation.test.ts`, one fragment pinned in
 * one place. `tests/unit/data-quality-rules.test.ts` pins the predicate
 * over its boundaries and `tests/integration/reports-advanced.test.ts`
 * asserts the database agrees with it row for row, which is the half a unit
 * test cannot reach.
 *
 * Pure — the registry's calendar and nothing else — so the rule, the sentence
 * that states it and the tests all read one file (CODING_STANDARDS 6.6, 8.1).
 */

/**
 * The oldest anybody in the register is taken to plausibly be.
 *
 * 120 years, which is past every verified human lifespan and therefore refuses
 * nobody who exists: the point is to catch `1826-04-01` typed for `1926-04-01`,
 * not to adjudicate an age. Generous on purpose — a data-quality report that
 * flagged the municipality's centenarians would be a report its readers learn
 * to ignore, and §40's own senior-citizen threshold is nowhere near this.
 */
export const IMPLAUSIBLE_AGE_YEARS = 120;

/**
 * The days a clerk types when the real date is unknown, beyond the "1 January
 * of some year" rule below.
 *
 * Both are epoch-adjacent: `1970-01-01` is the Unix epoch and is what an
 * uninitialised timestamp becomes on its way through most systems, and
 * `1969-12-31` is the same value read one timezone to the west — which is
 * precisely the bug the registry's own calendar exists to prevent (§78), seen
 * from the outside in data somebody imported. `1970-01-01` is already caught
 * as 1 January — and `1900-01-01`, the commonest placeholder of all, is caught
 * by the age ceiling before it even reaches that arm on any calendar this
 * decade. `1969-12-31` is caught by neither, and is the reason this list is
 * not empty.
 *
 * A closed list rather than a range, because each entry is a *specific* known
 * artefact. A range around the epoch would start flagging people born in the
 * late sixties, who are ordinary residents of a Philippine municipality today.
 */
export const PLACEHOLDER_DATES_OF_BIRTH = ["1969-12-31"] as const;

/**
 * The month and day a placeholder is overwhelmingly written as.
 *
 * "1 January of a year" is what a form fills in when only the year is known,
 * and it is the single most common way an unknown birthday enters a register.
 * Any year: `1900-01-01`, `1970-01-01` and `1985-01-01` are one pattern and
 * not three special cases.
 */
export const PLACEHOLDER_MONTH = 1;
export const PLACEHOLDER_DAY = 1;

/**
 * Why one record is on the list.
 *
 * A closed tuple for `REPORT_KEYS`' reason: `SUSPECT_DATE_REASON_LABELS`
 * below is a total record over it, so a fourth reason added here without a
 * label does not compile, and a reader is never shown a row whose explanation
 * is a raw enum member.
 */
export const SUSPECT_DATE_REASONS = [
  "FUTURE",
  "IMPLAUSIBLY_OLD",
  "PLACEHOLDER",
] as const;

export type SuspectDateReason = (typeof SUSPECT_DATE_REASONS)[number];

/**
 * The rule, resolved against a particular day.
 *
 * **A value and not a set of functions**, because the SQL predicate and the
 * TypeScript predicate both have to be built from it: a rule expressed as a
 * closure could only ever be one of the two, and the second would have been a
 * re-statement in the other language. Here both read `latestPlausible` and
 * `earliestPlausible` as the two bounds they are, and the placeholder halves
 * as the literals they are.
 *
 * Both bounds are *inclusive* and name days that are fine — a date of birth
 * equal to either is not flagged. Today is plainly not in the future, and
 * somebody who turns 120 today is the very edge of plausible rather than past
 * it.
 */
export type SuspectDateOfBirthRule = {
  /** Today: a date of birth after this is in the future. */
  readonly latestPlausible: string;
  /** `IMPLAUSIBLE_AGE_YEARS` before today: a date before this is too old. */
  readonly earliestPlausible: string;
  /** The exact days above, as a list the SQL binds and the predicate scans. */
  readonly placeholders: readonly string[];
};

/**
 * The rule as it stands on a given day.
 *
 * `today` is a parameter rather than a clock read inside, for the reason §40's
 * classification basis is resolved once per request (ADR-0020): every row of
 * one report must be judged against one day, or a report straddling midnight
 * would flag a record in its count and not in its rows.
 *
 * The lower bound is `IMPLAUSIBLE_AGE_YEARS` *years* expressed as days through
 * `calendarDaysBefore`, which is the registry's own calendar arithmetic and
 * handles the leap days by construction. It is approximate at the scale of a
 * day and that is fine: the boundary it draws is at 120 years, where a day
 * either way separates nobody.
 */
export function suspectDateOfBirthRule(today: string): SuspectDateOfBirthRule {
  return {
    latestPlausible: today,
    earliestPlausible: calendarDaysBefore(
      today,
      Math.round(IMPLAUSIBLE_AGE_YEARS * 365.2425),
    ),
    placeholders: PLACEHOLDER_DATES_OF_BIRTH,
  };
}

/**
 * Why this date of birth is suspect, or `null` when it is not.
 *
 * The reason and not a boolean, because the report shows it and because a rule
 * whose three arms are indistinguishable from outside is a rule nobody can
 * check. The order is the order a reader would reach for: a future date is
 * certainly wrong, an implausible age is nearly certainly wrong, and a
 * placeholder is a date that may well be right and is worth asking about.
 *
 * `dateOfBirth` is the column's own `YYYY-MM-DD`, which compares correctly as
 * a string — the same property §40's classification relies on.
 */
export function suspectDateOfBirth(
  dateOfBirth: string,
  rule: SuspectDateOfBirthRule,
): SuspectDateReason | null {
  if (dateOfBirth > rule.latestPlausible) {
    return "FUTURE";
  }

  if (dateOfBirth < rule.earliestPlausible) {
    return "IMPLAUSIBLY_OLD";
  }

  if (isPlaceholderDateOfBirth(dateOfBirth, rule)) {
    return "PLACEHOLDER";
  }

  return null;
}

/** `suspectDateOfBirth`'s answer as the question the count asks. */
export function isSuspectDateOfBirth(
  dateOfBirth: string,
  rule: SuspectDateOfBirthRule,
): boolean {
  return suspectDateOfBirth(dateOfBirth, rule) !== null;
}

/**
 * The placeholder arm, on its own because the SQL spells it in two pieces and
 * this is the one place that says they are one rule: the month-and-day pattern
 * and the exact list.
 *
 * Read off the string rather than through a `Date`, which would put a timezone
 * back into a comparison this file exists to keep free of one (§78).
 */
function isPlaceholderDateOfBirth(
  dateOfBirth: string,
  rule: SuspectDateOfBirthRule,
): boolean {
  const [, month, day] = dateOfBirth.split("-");

  return (
    (Number(month) === PLACEHOLDER_MONTH && Number(day) === PLACEHOLDER_DAY) ||
    rule.placeholders.includes(dateOfBirth)
  );
}

/**
 * What the report says the rule is, in the reader's words.
 *
 * Here rather than in the component, so the sentence a reader is shown and the
 * predicate that put their row on the list are declared together — a label
 * that drifted from its arm would be the report explaining itself wrongly,
 * which on a work list is worse than no explanation.
 */
export const SUSPECT_DATE_REASON_LABELS: {
  readonly [R in SuspectDateReason]: string;
} = {
  FUTURE: "Dated in the future",
  IMPLAUSIBLY_OLD: `Older than ${IMPLAUSIBLE_AGE_YEARS} years`,
  PLACEHOLDER: "A placeholder date (1 January, or an epoch date)",
};
