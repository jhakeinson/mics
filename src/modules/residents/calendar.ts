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
 * Its own file rather than a corner of `./contract.ts`, because two things now
 * need the same answer to "what day is it where the resident is": the
 * contract's future-dated-birth refusal, and §40's derivation of an age.
 * Two spellings of the calendar would mean a form that accepts a date of
 * birth the classification then reads as negative, for eight hours a day.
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
