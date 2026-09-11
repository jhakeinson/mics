import { z } from "zod";

import { MAX_RESIDENT_AGE_YEARS } from "./contract";

/**
 * §40's derived classification: age, age group, minor status and senior
 * citizen status, as arithmetic over calendar days (PRD §40; #75).
 *
 * **Nothing here is stored.** There is no classification column, no generated
 * column and no nightly job: the derivation happens on the way out of the
 * database, so there is nothing to recompute and nothing that can be stale.
 * A birthday is only half of why — the other half is that the thresholds are
 * *per municipality*, so a stored age group would be invalidated for a whole
 * tenant at once by an administrator moving one number. **ADR-0020 is the
 * argument in full**, and it is the one to read before proposing the column.
 *
 * Pure, total, and free of `Date` — and of the database, so a page, a form or
 * a test may import it (CODING_STANDARDS 6.6). Every input and every output
 * is a calendar day as `YYYY-MM-DD`, so there is no instant anywhere below and therefore no
 * timezone: the zone is spent once by `./calendar.ts` deciding what day it is,
 * and from there the arithmetic is the same wherever the process runs
 * (CODING_STANDARDS 8.1, §78).
 *
 * Three seams, because three later tickets consume different ones:
 *
 * - `residentClassification` is the row-to-reading function the resident's
 *   page and the registry list (#77) render.
 * - `classifyAge` is the classification on its own — an age and a pair of
 *   thresholds in, a group out — which is what makes the boundary ages
 *   testable without inventing a date of birth for each.
 * - `birthDateRangeForAgeGroup` is the same rule expressed as the range of
 *   dates of birth a group covers, which is what an age-group *filter* (#79)
 *   turns into SQL. It is exported precisely so the filter and the label on
 *   screen cannot disagree: both are this file, read from different ends.
 */

/**
 * §40's three groups, in age order.
 *
 * The database's vocabulary, not a clerk's — `src/app/residents/labels.ts`
 * holds the words a person reads, as it does for §39's other value sets. Not
 * a Postgres enum and not a column: there is nothing to store (see above), so
 * these are the values of a derivation rather than a domain the database
 * constrains.
 */
export const AGE_GROUPS = ["MINOR", "ADULT", "SENIOR"] as const;

export type AgeGroup = (typeof AGE_GROUPS)[number];

/**
 * The pair of numbers §40 makes configurable, resolved for one municipality.
 *
 * Both are *inclusive* bounds, and the names say which side each is on:
 * `minorMaxAge` is the oldest age still a minor (17 by default, so 18 is an
 * adult) and `seniorMinAge` is the youngest age already a senior citizen (60
 * by default, so 59 is an adult). Expressing them as the ages themselves
 * rather than as "the adult range" is what makes §40's default rules readable
 * in the code that applies them, and it is the shape the settings rows and the
 * environment variables already use.
 *
 * A value object, resolved once per request by `./thresholds.ts` and passed
 * in. This file never reads a database or an environment variable, so a
 * municipality's thresholds can only reach a classification by being handed
 * to it.
 */
export type ClassificationThresholds = {
  readonly minorMaxAge: number;
  readonly seniorMinAge: number;
};

/**
 * A threshold as a settings row may legitimately hold it — **the one
 * declaration of what a valid threshold is, read and write.**
 *
 * Parsed rather than cast, because the column is `jsonb` and the value is
 * administrator-supplied through #76: a string, a float or a negative number
 * is a row this code has to survive, not a shape it may assume
 * (CODING_STANDARDS 2.4).
 *
 * Exported so #76 refuses on the way in what this refuses on the way out. Two
 * copies would drift, and the drift has a direction that matters: a value the
 * write accepted and the read rejects is a municipality whose configured
 * policy silently does nothing. #76's write is
 * `updateClassificationThresholdsInput` below, and it composes this rather
 * than replacing it: the one rule it adds is that the *pair* must not overlap,
 * which is a property of two rows and something this schema — which only ever
 * sees one — cannot express. `classifyAge` documents what a read does with an
 * overlapping pair that got written before that check existed.
 *
 * The upper bound is the contract's own oldest recordable resident: a
 * threshold above it would classify an entire municipality into one group,
 * which is a typo and not a policy. Shared with the contract rather than
 * restated, so the two bounds cannot disagree about how old a person can be.
 */
export const classificationThresholdValue = z
  .number()
  .int()
  .min(0)
  .max(MAX_RESIDENT_AGE_YEARS);

/**
 * The message an overlapping pair is refused with, and the field it is
 * reported against (#76).
 *
 * Named rather than inlined because the same string has to be three things at
 * once: the issue the editor shows against an input, the `fieldErrors` entry
 * the route answers a non-browser caller with (ADR-0015), and what a test
 * asserts. It says which way to move rather than restating the rule —
 * "minorMaxAge < seniorMinAge" is true and unhelpful in a form field.
 */
export const OVERLAPPING_THRESHOLDS_MESSAGE =
  "The oldest age for a minor must be below the youngest age for a senior citizen.";

/** The input the pair is reported against, so the message lands on one input. */
export const OVERLAPPING_THRESHOLDS_FIELD = "minorMaxAge";

/**
 * §40's two numbers, each within the bound a stored row is read through, and
 * nothing said yet about the two of them together.
 *
 * The per-value bound is `classificationThresholdValue` and is deliberately
 * not restated: it is the same schema the read path parses a stored row
 * through, so a value this accepted and the read rejected — a municipality
 * whose configured policy silently does nothing — cannot exist.
 *
 * Separate from the composite below so the route can apply the two halves in
 * the order that lets it name a field on the wire: the pair rule is *our* copy
 * and may travel as a `fieldErrors` entry (ADR-0015), while a zod message is
 * authored against a schema and stays in the log (`src/lib/errors/map.ts`).
 * There is still one statement of each rule — `overlappingThresholds` below is
 * called by the composite and by the route, so neither can drift from the
 * other.
 */
export const classificationThresholdPair = z.object({
  minorMaxAge: classificationThresholdValue,
  seniorMinAge: classificationThresholdValue,
});

export type ClassificationThresholdPair = z.infer<typeof classificationThresholdPair>;

/**
 * The one rule #76 adds: the refusal an overlapping pair earns, or `null` when
 * the pair is coherent.
 *
 * A property of two numbers rather than of either — an administrator raising
 * the minor age to 64 while the senior age is 60 has written something §40
 * cannot mean, and neither number is wrong on its own. That is why the write
 * takes both and never one: a patch naming one of them would have to be judged
 * against whatever the other happens to be in the database, which is a refusal
 * the caller cannot see the cause of, and one that could blame a value they
 * never chose — the stored pair is not guaranteed coherent, and `classifyAge`
 * documents what a read does with one that is not. ADR-0021 is the argument in
 * full.
 *
 * Returned as the `fieldErrors` shape rather than as a boolean, in the shape
 * `brandColourRefusal` returns for the same reason (#40): the two consumers —
 * the schema below and the route — must attach the same message to the same
 * field, and a boolean would leave each to spell that out for itself.
 */
export function overlappingThresholds(
  pair: ClassificationThresholdPair,
): Record<string, string> | null {
  return pair.minorMaxAge < pair.seniorMinAge
    ? null
    : { [OVERLAPPING_THRESHOLDS_FIELD]: OVERLAPPING_THRESHOLDS_MESSAGE };
}

/**
 * §40's thresholds as a municipal administrator may set them (#76) — the
 * *pair*, and never one of them.
 *
 * The two rules above composed, which is what the editor parses: one call, one
 * message per input, before anything is sent. `path` puts the overlap on an
 * input rather than on the form, so it lands beside the number that has to
 * move.
 *
 * The route deliberately does not use this composite. It applies the same two
 * rules separately, so that the one refusal this ticket authors can reach a
 * caller that is not the editor as a named field (see
 * `src/app/api/settings/thresholds/route.ts`).
 *
 * Client-safe, like everything else in this file: zod and arithmetic, no
 * database and no request (CODING_STANDARDS 6.6).
 */
export const updateClassificationThresholdsInput = classificationThresholdPair.superRefine(
  (pair, ctx) => {
    const refusal = overlappingThresholds(pair);

    if (refusal !== null) {
      ctx.addIssue({
        code: "custom",
        message: refusal[OVERLAPPING_THRESHOLDS_FIELD]!,
        path: [OVERLAPPING_THRESHOLDS_FIELD],
      });
    }
  },
);

export type UpdateClassificationThresholdsInput = z.infer<
  typeof updateClassificationThresholdsInput
>;

/**
 * What §40 derives about one resident, on one day, under one municipality's
 * thresholds.
 *
 * `isMinor` and `isSenior` are carried beside `ageGroup` rather than left for
 * a reader to infer from it, because §40 names four derived facts and two of
 * them are what other law and policy keys off: a senior citizen's discount and
 * a minor's consent requirement are not "the age group happens to be SENIOR",
 * they are statuses. A surface that needs one should not have to know which
 * group value implies it.
 *
 * `asOf` travels with the reading, and it is not decoration. The whole claim
 * this module makes is "correct on the day it is read", so a payload that
 * carried an age without the day it was an age on would be unfalsifiable —
 * and a response cached across midnight would be indistinguishable from a
 * fresh one.
 */
export type ResidentClassification = {
  readonly age: number;
  readonly ageGroup: AgeGroup;
  readonly isMinor: boolean;
  readonly isSenior: boolean;
  /** The calendar day this reading was taken on, `YYYY-MM-DD`. */
  readonly asOf: string;
};

/** A calendar day taken apart, with no instant and no zone attached. */
type CalendarDate = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
};

const CALENDAR_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Days in a month, on the proleptic Gregorian calendar Postgres's `date` uses.
 *
 * The leap rule in full rather than `year % 4`: it is the only branch in this
 * file that a wrong answer would make wrong for a whole century, and 2100 is
 * inside the lifetime of a record written today.
 */
function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

    return leap ? 29 : 28;
  }

  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * A `YYYY-MM-DD` taken apart, or a throw.
 *
 * A throw and not CODING_STANDARDS 2.1's sentinel, deliberately: nothing
 * untrusted reaches this. Every date of birth was parsed by
 * `registerResidentInput` before it was written and comes back out of a `date`
 * column, and every "today" comes from `./calendar.ts`. A string that is not a
 * calendar day here is a defect in our own code, and a sentinel would let it
 * travel as a plausible-looking age instead of stopping.
 */
function parseCalendarDay(value: string): CalendarDate {
  const match = CALENDAR_DAY_PATTERN.exec(value);

  if (match === null) {
    throw new Error(`Not a calendar day: ${value}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new Error(`Not a calendar day: ${value}`);
  }

  return { year, month, day };
}

function formatCalendarDay(date: CalendarDate): string {
  const month = String(date.month).padStart(2, "0");
  const day = String(date.day).padStart(2, "0");

  return `${String(date.year).padStart(4, "0")}-${month}-${day}`;
}

/** Whether `date`'s month and day have arrived by `on`'s, within a year. */
function anniversaryPassed(date: CalendarDate, on: CalendarDate): boolean {
  return (
    on.month > date.month || (on.month === date.month && on.day >= date.day)
  );
}

/**
 * The same month and day, `years` earlier — with 29 February clamped back to
 * the 28th in a year that has no 29th.
 *
 * The clamp is what keeps the boundary dates below consistent with `ageOn`
 * above, and the two have to agree exactly or an age-group filter would
 * return a row the same page then labels differently (#79). `ageOn` treats
 * somebody born on 29 February as having their birthday on 1 March in a
 * common year, because `anniversaryPassed` compares `(month, day)` pairs and
 * `(2, 28)` does not reach `(2, 29)`. Clamping down here is the same rule from
 * the other side: asked for "29 February, 18 years before a leap day", it
 * answers the 28th, which is the latest real day whose anniversary has passed
 * by that leap day. Nothing falls in the gap, because in a common year there
 * is no day between the 28th of February and the 1st of March.
 */
function subtractYears(date: CalendarDate, years: number): CalendarDate {
  const year = date.year - years;

  return {
    year,
    month: date.month,
    day: Math.min(date.day, daysInMonth(year, date.month)),
  };
}

/** The next calendar day, rolling the month and the year. */
function nextDay(date: CalendarDate): CalendarDate {
  if (date.day < daysInMonth(date.year, date.month)) {
    return { ...date, day: date.day + 1 };
  }

  if (date.month < 12) {
    return { year: date.year, month: date.month + 1, day: 1 };
  }

  return { year: date.year + 1, month: 1, day: 1 };
}

/**
 * A resident's age in completed years on a given calendar day (§40).
 *
 * Completed years, which is what "age" means on every Philippine form: the
 * count goes up on the birthday itself and not the day after, so somebody born
 * on 15 January 2008 is 18 on 15 January 2026 and 17 on the 14th.
 *
 * Total rather than validating: a date of birth after `on` returns a negative
 * age instead of a refusal. `registerResidentInput` already refuses a
 * future-dated birth at the boundary (CODING_STANDARDS 2.4), so a negative
 * here means the row predates that check or the clock moved — and a negative
 * number is a legible symptom, while a throw on a read path would take down a
 * resident's page over a bad row.
 */
export function ageOn(dateOfBirth: string, on: string): number {
  const birth = parseCalendarDay(dateOfBirth);
  const day = parseCalendarDay(on);
  const years = day.year - birth.year;

  return anniversaryPassed(birth, day) ? years : years - 1;
}

/**
 * §40's rule: an age and a municipality's thresholds in, one group out.
 *
 * Minor is asked first, and the order is the tie-break for a pair of
 * thresholds that overlap — `minorMaxAge` at or above `seniorMinAge`. #76
 * refuses to *write* such a pair, but this function is not where that is
 * enforced: a pair can also arrive from a row written before that validation
 * existed, and a total function with a documented tie-break is better than a
 * throw on a read path. The consequence is stated rather than hidden: under an
 * overlapping pair the younger reading wins, every age is minor or senior, and
 * `birthDateRangeForAgeGroup("ADULT")` returns an empty range — so the filter
 * and the labels still agree with each other.
 */
export function classifyAge(
  age: number,
  thresholds: ClassificationThresholds,
): AgeGroup {
  if (age <= thresholds.minorMaxAge) {
    return "MINOR";
  }

  return age >= thresholds.seniorMinAge ? "SENIOR" : "ADULT";
}

/**
 * Everything §40 derives about a date of birth, on one day, under one
 * municipality's thresholds — the function a row-to-reading render calls.
 *
 * The three arguments are in the order they vary: the resident changes per
 * row, the thresholds and the day are the request's and are resolved once by
 * `./thresholds.ts`. That ordering is the interface #77's list depends on —
 * one basis, mapped over a page of rows, with no database access per row.
 */
export function residentClassification(
  dateOfBirth: string,
  thresholds: ClassificationThresholds,
  on: string,
): ResidentClassification {
  const age = ageOn(dateOfBirth, on);
  const ageGroup = classifyAge(age, thresholds);

  return {
    age,
    ageGroup,
    // Read off the group rather than re-derived from the age, so the three
    // answers cannot disagree about one resident.
    isMinor: ageGroup === "MINOR",
    isSenior: ageGroup === "SENIOR",
    asOf: on,
  };
}

/**
 * §40's basis for one request: the thresholds that apply, and the day the
 * derivation is read against.
 *
 * **Resolve one of these per request and apply it to every row.** That is the
 * interface, and it is what keeps a page of residents (#77) from becoming a
 * page of queries: nothing in this file touches a database, so the only way to
 * classify a resident is to hold a basis somebody already resolved.
 * `resolveClassificationBasis` in `./thresholds.ts` is the one thing that
 * produces one, and it needs a tenant and a database to do it.
 *
 * `asOf` is captured with the thresholds rather than read per row for the same
 * reason: every row on one page must be classified against the same day, or a
 * list rendered across midnight would show two answers to "how old is this
 * person" in one table.
 *
 * The type is declared here, in the pure half, because it is a plain value
 * with no tenant on it: the tenant was needed to *resolve* it and is not
 * needed to *apply* it. Server callers reach it through
 * `@/modules/residents`.
 */
export type ResidentClassificationBasis = {
  readonly thresholds: ClassificationThresholds;
  readonly asOf: string;
};

/**
 * §40's derivation for one resident against a basis already resolved — the
 * call a row-to-payload or a row-to-cell makes.
 *
 * The two-argument form exists so a caller mapping a page of rows names the
 * basis once and the resident once, and cannot accidentally pair one row's
 * date of birth with another day's thresholds.
 */
export function classifyOnBasis(
  dateOfBirth: string,
  basis: ResidentClassificationBasis,
): ResidentClassification {
  return residentClassification(dateOfBirth, basis.thresholds, basis.asOf);
}

/**
 * A closed range of dates of birth, both ends inclusive, either end open.
 *
 * `null` is an open end and not a missing value: the minors of a municipality
 * have no earliest date of birth to bound them, because the youngest resident
 * is the one registered today. A filter builds `date_of_birth >= from` and
 * `date_of_birth <= to` from whichever ends are present (#79).
 *
 * `from` after `to` is a legitimate value meaning "no dates of birth at all",
 * which is what the adult range of an overlapping pair of thresholds is. SQL
 * built from it returns no rows, which is the same answer `classifyAge` gives.
 */
export type BirthDateRange = {
  readonly from: string | null;
  readonly to: string | null;
};

/**
 * The latest date of birth that is already `age` years old on `on` —
 * `date_of_birth <= this` is "aged `age` or older".
 *
 * The same month and day, `age` years earlier: somebody born on exactly that
 * day has their birthday on `on` itself, and by `ageOn`'s reckoning is
 * therefore already `age`. Anyone born a day later is a day short.
 */
export function latestBirthDateForAge(on: string, age: number): string {
  return formatCalendarDay(subtractYears(parseCalendarDay(on), age));
}

/**
 * The earliest date of birth that is still no more than `age` years old on
 * `on` — `date_of_birth >= this` is "aged `age` or younger".
 *
 * `age + 1` years back, then one day forward: the day `age + 1` years before
 * `on` is somebody's `age + 1`-th birthday, so the first date of birth that
 * has *not* had it is the day after. The one-day step is what makes this the
 * exact complement of `latestBirthDateForAge` rather than an off-by-one
 * against it, and it is why the two together partition the calendar with no
 * resident falling between two age groups.
 */
export function earliestBirthDateForAge(on: string, age: number): string {
  return formatCalendarDay(nextDay(subtractYears(parseCalendarDay(on), age + 1)));
}

/**
 * §40's classification read from the other end: the dates of birth that fall
 * in one age group on one day, under one municipality's thresholds.
 *
 * **This is the export #79's age-group filter is built on, and the reason it
 * is a range rather than a predicate over rows.** A filter that classified in
 * TypeScript would have to read every resident of the tenant to find the
 * minors, which §82's scale rules out and CODING_STANDARDS 4.7 forbids; one
 * that recomputed the arithmetic in SQL would be a second implementation of
 * §40 to keep in step with this one. A range keeps the arithmetic here, once,
 * and hands the database two comparisons against the indexed
 * `date_of_birth` column (§83's `(municipality_id, date_of_birth)`) — which is
 * also why nothing in this phase needs a classification column to filter on.
 *
 * The ranges are the boundaries of `classifyAge`, restated as dates:
 *
 * - **MINOR** is `age <= minorMaxAge`, so every date of birth from the
 *   `minorMaxAge`-year-old's onwards. Open at the recent end — a resident
 *   registered today is a minor.
 * - **SENIOR** is `age >= seniorMinAge`, so every date of birth up to the
 *   `seniorMinAge`-year-old's. Open at the distant end.
 * - **ADULT** is what is left, bounded at both ends by the neighbouring
 *   group's first age: no older than `seniorMinAge - 1` and no younger than
 *   `minorMaxAge + 1`.
 */
export function birthDateRangeForAgeGroup(
  ageGroup: AgeGroup,
  thresholds: ClassificationThresholds,
  on: string,
): BirthDateRange {
  switch (ageGroup) {
    case "MINOR":
      return {
        from: earliestBirthDateForAge(on, thresholds.minorMaxAge),
        to: null,
      };
    case "SENIOR":
      return {
        from: null,
        to: latestBirthDateForAge(on, thresholds.seniorMinAge),
      };
    case "ADULT":
      return {
        from: earliestBirthDateForAge(on, thresholds.seniorMinAge - 1),
        to: latestBirthDateForAge(on, thresholds.minorMaxAge + 1),
      };
  }
}
