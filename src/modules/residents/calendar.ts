/**
 * The calendar the registry's dates are read on (PRD §39, §40; #75).
 *
 * `date_of_birth` is a `date` column and every date derived from it is a
 * calendar day, so this file is the one place a `Date` — an instant — is
 * turned into one, and the only place the timezone that conversion depends on
 * is named. Everything downstream of `residentCalendarToday()` is string
 * arithmetic over `YYYY-MM-DD`, which is why §40's classification has no
 * timezone in it at all: the zone is spent once, here, and never again.
 *
 * Its own file rather than a corner of `./contract.ts`, because three things
 * need the same answer to "what day is it where the resident is": the
 * contract's future-dated-birth refusal, §40's derivation of an age, and
 * §52's date-range filters over the two timestamp columns (#79). Two
 * spellings of the calendar would mean a form that accepts a date of birth the
 * classification then reads as negative, for eight hours a day — and a filter
 * for "registered today" that answers with yesterday's registrations for a
 * working morning.
 *
 * It imports nothing, so a `"use client"` form may reach it through the
 * contract without pulling anything server-side into the browser bundle
 * (CODING_STANDARDS 6.6).
 */

/**
 * The zone the registry's "today" is read in.
 *
 * Named, and not the server's own: "today" is what a clerk in a barangay hall
 * would write on the form, and the process may be running anywhere. UTC is the
 * wrong answer by eight hours — between midnight and 08:00 in Manila it is
 * still yesterday in UTC, so a baby born this morning would be refused as born
 * in the future and a resident who turned 18 overnight would still read as a
 * minor for a working morning. That is the exact timezone dependence
 * `date_of_birth`'s `date` type exists to avoid, and it would be reintroduced
 * by the code reading the column rather than by the column.
 *
 * A single national timezone is correct rather than a simplification: the
 * Philippines observes PST (UTC+8) countrywide and has no daylight saving, so
 * there is no offset to resolve per municipality and no transition day on
 * which a birthday would land twice or not at all.
 */
export const RESIDENT_CALENDAR_TIME_ZONE = "Asia/Manila";

/**
 * A moment as the Philippine calendar's `YYYY-MM-DD`.
 *
 * `en-CA` because its short date format *is* ISO 8601, so the parts need no
 * reassembling; the timezone is what the conversion is for. Constructed once
 * because `Intl.DateTimeFormat` is expensive to build and this is on the path
 * of every resident read.
 */
const CALENDAR_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: RESIDENT_CALENDAR_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The calendar day an instant falls on, where the resident is. */
export function calendarDay(at: Date): string {
  return CALENDAR_DAY.format(at);
}

/**
 * Today, where the resident is — the day every derivation in §40 is read
 * against.
 *
 * Called once per request by the caller that resolves §40's basis, not once
 * per row: a page of residents must all be classified against the same day,
 * and a list that straddled midnight would otherwise show two different
 * answers to "how old is this person" in one table.
 */
export function residentCalendarToday(): string {
  return calendarDay(new Date());
}

/**
 * The offset the Philippine calendar is at, written as ISO 8601 wants it.
 *
 * A literal rather than a lookup, and it is the same fact
 * `RESIDENT_CALENDAR_TIME_ZONE` states from the other side: the Philippines
 * observes UTC+8 countrywide and has no daylight saving, so there is no
 * transition day on which this is wrong and no per-municipality offset to
 * resolve. That is what makes the two functions below exact rather than
 * approximate, and it is the assumption to come back to if this ever has to
 * serve a second country.
 */
const RESIDENT_CALENDAR_UTC_OFFSET = "+08:00";

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;

/**
 * The instant a calendar day begins, where the resident is (#79).
 *
 * §52's registration and update filters are *days* — a reader types "since 1
 * January" — and `created_at` and `updated_at` are instants. Something has to
 * turn the one into the other, and this file is where the registry spends its
 * timezone, so it is here rather than in the repository that builds the
 * comparison (§78, CODING_STANDARDS 8.1).
 *
 * A `Date` and not SQL: the bound is a parameter the driver binds, so the
 * column stays bare on the left of the comparison and §83's index over it can
 * be used. A filter written as `date(created_at) = '2026-01-01'` would be a
 * function applied to the column, which is the one shape of predicate that
 * cannot be index-backed at §82's scale (#80 measures the plan).
 *
 * `day` must be a `YYYY-MM-DD` that exists — every caller takes one from
 * `z.iso.date()`, which checks the day as well as the shape — and an invalid
 * one yields an invalid `Date` rather than a throw, which the driver then
 * refuses. That is deliberate: the parse at the boundary is where an
 * unreadable day is turned into *no filter at all* (CODING_STANDARDS 2.4), and
 * a second forgiving reading here would hide a filter that stopped working.
 */
export function calendarDayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000${RESIDENT_CALENDAR_UTC_OFFSET}`);
}

/**
 * The instant the day *after* `day` begins — the exclusive upper bound of an
 * inclusive day range (#79).
 *
 * §52's ranges include both ends, and an inclusive end over an instant column
 * has to be written as `< the next midnight` rather than as `<= the same day`:
 * a resident registered at 14:30 on the closing day is inside the range the
 * reader asked for, and `created_at <= '2026-03-31'` would exclude them along
 * with everybody else registered after midnight that day.
 *
 * Exactly 24 hours, which is arithmetic on an instant rather than on the
 * calendar, and is exact for the reason `RESIDENT_CALENDAR_UTC_OFFSET` gives:
 * with no daylight saving every Philippine day is 24 hours long, so this lands
 * on the next midnight and never an hour either side of it. It also rolls
 * months and years without knowing anything about them.
 */
export function nextCalendarDayStart(day: string): Date {
  return new Date(calendarDayStart(day).getTime() + DAY_IN_MILLISECONDS);
}

/**
 * The calendar day `days` days before `day`, where the resident is (#120).
 *
 * §48's "the last 30 days" is a span of calendar days and has to be *named* as
 * one: both ends travel into §52's `registeredFrom`/`registeredTo` so the
 * figure and the list it opens describe the same window
 * (`@/modules/dashboard/recent-activity`). Naming it means shifting a day, and
 * this file is where a day is arithmetic rather than a `Date`.
 *
 * Exact for the reason `nextCalendarDayStart` is exact: with no daylight saving
 * every Philippine day is 24 hours long, so subtracting whole days from a local
 * midnight lands on a local midnight and never an hour either side of it. It
 * rolls months and years without knowing anything about them.
 *
 * `days` is a count of days back and may be zero, which is `day` itself.
 */
export function calendarDaysBefore(day: string, days: number): string {
  return calendarDay(
    new Date(calendarDayStart(day).getTime() - days * DAY_IN_MILLISECONDS),
  );
}

/**
 * How many calendar days a range covers, both ends inclusive (#130).
 *
 * The inverse of `calendarDaysBefore` beside it, and here for the same reason:
 * a span of days is arithmetic on the registry's calendar, and this file is
 * where that arithmetic lives. §53's activity reports let a reader choose the
 * window rather than take §48's fixed thirty days, so something has to say how
 * wide the window they chose actually is — and a report that measured its own
 * span against `Date.now()` would be a second reading of "which day is it"
 * (`@/modules/reports/window` is the caller, and states why the ceiling
 * exists).
 *
 * Inclusive of both ends, which is the same reading `residentDayRange` gives
 * the two bounds it compares: a range whose `from` and `to` are one day is one
 * day wide, not zero. So `RECENT_ACTIVITY_DAYS` days back from today measures
 * as exactly `RECENT_ACTIVITY_DAYS`.
 *
 * Exact for `calendarDaysBefore`'s reason — with no daylight saving every
 * Philippine day is 24 hours long — and `Math.round` rather than a division
 * left bare, so a floating-point remainder can never make a whole number of
 * days come back one short.
 *
 * A backwards range measures negative rather than throwing. The caller that
 * cares is the one rejecting it, and a helper that threw would take the
 * decision about *which* refusal the reader is shown away from it.
 */
export function calendarDaysBetween(from: string, to: string): number {
  const span = calendarDayStart(to).getTime() - calendarDayStart(from).getTime();

  return Math.round(span / DAY_IN_MILLISECONDS) + 1;
}
