import { describe, expect, it } from "vitest";

import {
  calendarDay,
  calendarDayStart,
  nextCalendarDayStart,
  residentCalendarToday,
} from "@/modules/residents/calendar";
import { MAX_RESIDENT_AGE_YEARS } from "@/modules/residents/contract";
import {
  AGE_GROUPS,
  ageOn,
  classificationThresholdValue,
  birthDateRangeForAgeGroup,
  classifyAge,
  classifyOnBasis,
  earliestBirthDateForAge,
  latestBirthDateForAge,
  residentClassification,
  type ClassificationThresholds,
} from "@/modules/residents/classification";

/**
 * §40's derivation, at the seam CODING_STANDARDS 8.1 asks for it: pure
 * functions, no database, no request (#75).
 *
 * What is being pinned is not "the arithmetic is arithmetic". It is the three
 * places §40 is easy to get wrong and expensive to get wrong in:
 *
 * - **The birthday itself.** Age goes up on the day, not the day after, so a
 *   resident turning 18 is an adult from the morning of their birthday. An
 *   off-by-one here is a minor being served as an adult, or the reverse.
 * - **The leap day.** A resident born on 29 February has no birthday in three
 *   years out of four, and the convention has to be the same in the row-to-
 *   label direction and in the date-range direction or #79's filter would
 *   return residents the page then labels differently.
 * - **The timezone.** "Today" is Manila's, not the server's, so a resident
 *   who turns 18 at midnight in a barangay hall reads as 18 there — and not
 *   eight hours later.
 *
 * The boundary ages are tested against `classifyAge` directly rather than
 * through a date of birth, because the boundary is what the thresholds mean
 * and inventing a birthday for each would test the arithmetic twice and the
 * rule once.
 */

/** §40's own defaults, which the seed and the environment both carry. */
const DEFAULTS: ClassificationThresholds = { minorMaxAge: 17, seniorMinAge: 60 };

describe("age on a calendar day (§40)", () => {
  it("counts completed years", () => {
    expect(ageOn("1990-01-15", "2026-09-11")).toBe(36);
    expect(ageOn("2026-09-11", "2026-09-11")).toBe(0);
  });

  it("goes up on the birthday itself, not the day after", () => {
    // The case story 7 is about: nobody enters anything, and the reading
    // changes overnight.
    expect(ageOn("2008-01-15", "2026-01-14")).toBe(17);
    expect(ageOn("2008-01-15", "2026-01-15")).toBe(18);
    expect(ageOn("2008-01-15", "2026-01-16")).toBe(18);
  });

  it("does not roll a birthday forward across a month or a year", () => {
    expect(ageOn("2008-03-01", "2026-02-28")).toBe(17);
    expect(ageOn("2008-12-31", "2026-01-01")).toBe(17);
    expect(ageOn("2008-12-31", "2026-12-31")).toBe(18);
  });

  it("gives a resident born on 29 February their birthday on 1 March in a common year", () => {
    // 2026 has no 29 February. The convention is the one `anniversaryPassed`
    // implements — the 28th has not reached the 29th — and it is the same
    // convention the date ranges below are built on.
    expect(ageOn("2008-02-29", "2026-02-28")).toBe(17);
    expect(ageOn("2008-02-29", "2026-03-01")).toBe(18);
  });

  it("gives them their birthday on the 29th in a leap year", () => {
    expect(ageOn("2008-02-29", "2028-02-28")).toBe(19);
    expect(ageOn("2008-02-29", "2028-02-29")).toBe(20);
  });

  it("counts across a century that is not a leap year", () => {
    // 2100 is divisible by 4 and not a leap year, which `year % 4` would get
    // wrong for every February date in it.
    expect(ageOn("2096-02-29", "2100-02-28")).toBe(3);
    expect(ageOn("2096-02-29", "2100-03-01")).toBe(4);
  });

  it("reports a future date of birth as a negative age rather than throwing", () => {
    // The contract refuses one at the boundary; a read path must not fall over
    // on a row that predates the check.
    expect(ageOn("2030-01-01", "2026-09-11")).toBe(-4);
  });

  it("refuses a string that is not a calendar day", () => {
    expect(() => ageOn("2026-02-30", "2026-09-11")).toThrow(/calendar day/);
    expect(() => ageOn("15/01/1990", "2026-09-11")).toThrow(/calendar day/);
    expect(() => ageOn("1990-01-15", "not a day")).toThrow(/calendar day/);
  });
});

describe("classification at the boundary ages §40's defaults make interesting", () => {
  it("makes 17 a minor and 18 an adult", () => {
    expect(classifyAge(17, DEFAULTS)).toBe("MINOR");
    expect(classifyAge(18, DEFAULTS)).toBe("ADULT");
  });

  it("makes 59 an adult and 60 a senior citizen", () => {
    expect(classifyAge(59, DEFAULTS)).toBe("ADULT");
    expect(classifyAge(60, DEFAULTS)).toBe("SENIOR");
  });

  it("classifies a newborn and the oldest recordable resident", () => {
    expect(classifyAge(0, DEFAULTS)).toBe("MINOR");
    expect(classifyAge(130, DEFAULTS)).toBe("SENIOR");
  });

  it("moves the boundary with the thresholds, not with the code", () => {
    // The whole point of the thresholds being configurable: the same age reads
    // differently under a municipality that set 20 and 65.
    const local: ClassificationThresholds = { minorMaxAge: 20, seniorMinAge: 65 };

    expect(classifyAge(18, local)).toBe("MINOR");
    expect(classifyAge(21, local)).toBe("ADULT");
    expect(classifyAge(60, local)).toBe("ADULT");
    expect(classifyAge(65, local)).toBe("SENIOR");
  });

  it("takes the younger reading when a pair of thresholds overlaps", () => {
    // #76 refuses to write such a pair. This is the documented tie-break for
    // one that arrives anyway, so a read path has a defined answer.
    const overlapping: ClassificationThresholds = { minorMaxAge: 20, seniorMinAge: 18 };

    expect(classifyAge(19, overlapping)).toBe("MINOR");
    expect(classifyAge(21, overlapping)).toBe("SENIOR");
  });

  it("derives all four of §40's facts together, with the day it read them on", () => {
    expect(residentClassification("2008-01-15", DEFAULTS, "2026-01-14")).toEqual({
      age: 17,
      ageGroup: "MINOR",
      isMinor: true,
      isSenior: false,
      asOf: "2026-01-14",
    });

    expect(residentClassification("1960-01-15", DEFAULTS, "2026-01-15")).toEqual({
      age: 66,
      ageGroup: "SENIOR",
      isMinor: false,
      isSenior: true,
      asOf: "2026-01-15",
    });
  });

  it("applies one basis to many residents", () => {
    // The interface #77's page of rows depends on: one basis, no database.
    const basis = { thresholds: DEFAULTS, asOf: "2026-01-14" };

    expect(
      ["2008-01-15", "1990-01-15", "1960-01-15"].map(
        (dateOfBirth) => classifyOnBasis(dateOfBirth, basis).ageGroup,
      ),
    ).toEqual(["MINOR", "ADULT", "SENIOR"]);
  });
});

describe("the calendar the derivation is read on", () => {
  it("reads today in Manila, not in UTC", () => {
    // 16:30 UTC is half past midnight in Manila, so the calendar has already
    // turned over where the resident is. A derivation on the server's UTC day
    // would leave a resident who turned 18 at midnight reading as 17 all
    // morning — the exact staleness §40 exists to avoid, reintroduced by the
    // code rather than by a column.
    const justAfterManilaMidnight = new Date("2026-01-14T16:30:00.000Z");

    expect(calendarDay(justAfterManilaMidnight)).toBe("2026-01-15");
    expect(justAfterManilaMidnight.toISOString().slice(0, 10)).toBe("2026-01-14");

    expect(ageOn("2008-01-15", calendarDay(justAfterManilaMidnight))).toBe(18);
  });

  it("does not shift a day at either end of it", () => {
    expect(calendarDay(new Date("2026-01-14T16:00:00.000Z"))).toBe("2026-01-15");
    expect(calendarDay(new Date("2026-01-14T15:59:59.000Z"))).toBe("2026-01-14");
  });

  it("has no daylight saving to straddle", () => {
    // The Philippines observes UTC+8 countrywide and year-round, so the
    // offset is the same in January and in July. A zone with a transition
    // would make one calendar day 23 hours long and a birthday ambiguous.
    expect(calendarDay(new Date("2026-01-01T16:00:00.000Z"))).toBe("2026-01-02");
    expect(calendarDay(new Date("2026-07-01T16:00:00.000Z"))).toBe("2026-07-02");
  });

  it("answers today as a calendar day", () => {
    expect(residentCalendarToday()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(residentCalendarToday()).toBe(calendarDay(new Date()));
  });
});

/**
 * The two bounds §52's date-range filters compare a timestamp column against
 * (#79).
 *
 * The property under test is that the pair **partitions the calendar**: the
 * last instant of a Philippine day is inside that day's range and the first
 * instant of the next is not, with nothing between them. An off-by-one here is
 * a resident registered in the afternoon of the closing day who does not
 * appear in the range that names it — the most plausible way for a date filter
 * to be quietly wrong, and one that a count-based test would never see.
 */
describe("the instants §52's day ranges compare against (#79)", () => {
  it("starts a day at midnight in Manila, not in UTC", () => {
    // 16:00 the previous day in UTC, which is what a `timestamptz` comparison
    // has to be against or "registered on the 15th" means the server's 15th.
    expect(calendarDayStart("2026-01-15").toISOString()).toBe(
      "2026-01-14T16:00:00.000Z",
    );
    expect(calendarDay(calendarDayStart("2026-01-15"))).toBe("2026-01-15");
  });

  it("ends an inclusive day at the next day's midnight", () => {
    expect(nextCalendarDayStart("2026-03-31").toISOString()).toBe(
      "2026-03-31T16:00:00.000Z",
    );
    expect(nextCalendarDayStart("2026-03-31")).toEqual(
      calendarDayStart("2026-04-01"),
    );
  });

  it("includes the whole of the closing day and none of the next", () => {
    const end = nextCalendarDayStart("2026-03-31");
    const lastMomentOfTheDay = new Date(end.getTime() - 1);

    expect(calendarDay(lastMomentOfTheDay)).toBe("2026-03-31");
    // Strictly less than the bound, which is why the comparison is `<` and
    // not `<=` against the closing day's own midnight.
    expect(lastMomentOfTheDay < end).toBe(true);
    expect(calendarDay(end)).toBe("2026-04-01");
  });

  it("rolls a month and a year without knowing about either", () => {
    expect(nextCalendarDayStart("2026-01-31")).toEqual(calendarDayStart("2026-02-01"));
    expect(nextCalendarDayStart("2026-12-31")).toEqual(calendarDayStart("2027-01-01"));
    // And a leap day, which is the case a 24-hour step would get wrong if the
    // calendar had transitions in it.
    expect(nextCalendarDayStart("2024-02-28")).toEqual(calendarDayStart("2024-02-29"));
    expect(nextCalendarDayStart("2024-02-29")).toEqual(calendarDayStart("2024-03-01"));
  });

  it("is the same 24 hours in January and in July, having no daylight saving", () => {
    for (const day of ["2026-01-15", "2026-07-15"]) {
      expect(nextCalendarDayStart(day).getTime() - calendarDayStart(day).getTime()).toBe(
        24 * 60 * 60 * 1000,
      );
    }
  });
});

/**
 * The boundary arithmetic #79 turns into a `date_of_birth` range.
 *
 * Every case here is the same assertion in two directions: a date inside the
 * range classifies into the group, and the day just outside it does not. That
 * is the property the filter and the label on screen have to share, and it is
 * the one an off-by-one breaks.
 */
describe("dates of birth for an age (the range #79 filters on)", () => {
  const ON = "2026-09-11";

  it("bounds 'aged 18 or older' at the 18-year-old's own birthday", () => {
    const latest = latestBirthDateForAge(ON, 18);

    expect(latest).toBe("2008-09-11");
    expect(ageOn(latest, ON)).toBe(18);
    // One day later is a day short.
    expect(ageOn("2008-09-12", ON)).toBe(17);
  });

  it("bounds 'aged 17 or younger' at the day after the 18th birthday", () => {
    const earliest = earliestBirthDateForAge(ON, 17);

    expect(earliest).toBe("2008-09-12");
    expect(ageOn(earliest, ON)).toBe(17);
    expect(ageOn("2008-09-11", ON)).toBe(18);
  });

  it("meets exactly, leaving nobody between two age groups", () => {
    // The senior bound and the adult bound are consecutive days: there is no
    // date of birth that is in neither range and none that is in both.
    const oldestAdult = earliestBirthDateForAge(ON, DEFAULTS.seniorMinAge - 1);
    const youngestSenior = latestBirthDateForAge(ON, DEFAULTS.seniorMinAge);

    expect(ageOn(oldestAdult, ON)).toBe(59);
    expect(ageOn(youngestSenior, ON)).toBe(60);
    expect(new Date(oldestAdult).getTime() - new Date(youngestSenior).getTime()).toBe(
      24 * 60 * 60 * 1000,
    );
  });

  it("rolls a month and a year at the boundary", () => {
    expect(earliestBirthDateForAge("2026-12-31", 17)).toBe("2009-01-01");
    expect(latestBirthDateForAge("2026-01-01", 18)).toBe("2008-01-01");
  });

  it("clamps a leap day to the 28th, consistently with how the age is counted", () => {
    // Asked for "29 February, 18 years before a leap day", in a year that has
    // no 29th. The answer has to be a date whose 18th birthday has passed by
    // the leap day, and the 28th is the latest such date.
    const latest = latestBirthDateForAge("2024-02-29", 18);

    expect(latest).toBe("2006-02-28");
    expect(ageOn(latest, "2024-02-29")).toBe(18);

    const earliest = earliestBirthDateForAge("2024-02-29", 17);

    expect(earliest).toBe("2006-03-01");
    expect(ageOn(earliest, "2024-02-29")).toBe(17);
    // Nothing falls in the gap: 2006 has no 29 February.
    expect(new Date(earliest).getTime() - new Date(latest).getTime()).toBe(
      24 * 60 * 60 * 1000,
    );
  });
});

describe("the age-group range (§40 read from the filter's end, #79)", () => {
  const ON = "2026-09-11";

  it("leaves the minors open at the recent end — a resident registered today is one", () => {
    expect(birthDateRangeForAgeGroup("MINOR", DEFAULTS, ON)).toEqual({
      from: "2008-09-12",
      to: null,
    });
  });

  it("leaves the senior citizens open at the distant end", () => {
    expect(birthDateRangeForAgeGroup("SENIOR", DEFAULTS, ON)).toEqual({
      from: null,
      to: "1966-09-11",
    });
  });

  it("bounds the adults at both ends, by the neighbouring groups' first ages", () => {
    expect(birthDateRangeForAgeGroup("ADULT", DEFAULTS, ON)).toEqual({
      from: "1966-09-12",
      to: "2008-09-11",
    });
  });

  it("agrees with the classification at every boundary it draws", () => {
    // The property that makes #79's filter and the label on screen one rule:
    // each end of every range classifies into the group, and the day just
    // outside that end does not. `from` is the earliest date of birth in the
    // group, so the day before it is outside; `to` is the latest, so the day
    // after it is.
    for (const ageGroup of AGE_GROUPS) {
      const { from, to } = birthDateRangeForAgeGroup(ageGroup, DEFAULTS, ON);

      if (from !== null) {
        expect(classifyAge(ageOn(from, ON), DEFAULTS)).toBe(ageGroup);
        expect(classifyAge(ageOn(dayBefore(from), ON), DEFAULTS)).not.toBe(ageGroup);
      }

      if (to !== null) {
        expect(classifyAge(ageOn(to, ON), DEFAULTS)).toBe(ageGroup);
        expect(classifyAge(ageOn(dayAfter(to), ON), DEFAULTS)).not.toBe(ageGroup);
      }
    }
  });

  it("covers every date of birth exactly once", () => {
    // A resident is in one group and no other, whichever day they were born
    // on — including the two boundary days themselves.
    const days = [
      "2026-09-11",
      "2008-09-12",
      "2008-09-11",
      "1990-01-15",
      "1966-09-12",
      "1966-09-11",
      "1900-01-01",
    ];

    for (const dateOfBirth of days) {
      const matching = AGE_GROUPS.filter((ageGroup) =>
        withinRange(dateOfBirth, birthDateRangeForAgeGroup(ageGroup, DEFAULTS, ON)),
      );

      expect(matching).toEqual([classifyAge(ageOn(dateOfBirth, ON), DEFAULTS)]);
    }
  });

  it("returns an empty adult range when the thresholds overlap", () => {
    // The other half of the documented tie-break: no age classifies as an
    // adult under an overlapping pair, so no date of birth may either. A
    // `from` after a `to` is what SQL needs to return no rows.
    const overlapping: ClassificationThresholds = { minorMaxAge: 20, seniorMinAge: 18 };
    const { from, to } = birthDateRangeForAgeGroup("ADULT", overlapping, ON);

    expect(from).not.toBeNull();
    expect(to).not.toBeNull();
    expect(from! > to!).toBe(true);
  });
});

/**
 * A calendar day shifted by whole days, for the boundary assertions above.
 *
 * Deliberately not the module's own arithmetic: a helper that reused
 * `subtractYears` and `nextDay` would let one bug agree with itself. `Date` in
 * UTC is safe here because both ends are midnight UTC and nothing about these
 * two functions is a claim about a timezone.
 */
function shiftDays(day: string, days: number): string {
  const shifted = new Date(`${day}T00:00:00.000Z`);

  shifted.setUTCDate(shifted.getUTCDate() + days);

  return shifted.toISOString().slice(0, 10);
}

const dayBefore = (day: string) => shiftDays(day, -1);
const dayAfter = (day: string) => shiftDays(day, 1);

/** Whether a date of birth falls inside an inclusive, possibly open range. */
function withinRange(
  dateOfBirth: string,
  range: { from: string | null; to: string | null },
): boolean {
  return (
    (range.from === null || dateOfBirth >= range.from) &&
    (range.to === null || dateOfBirth <= range.to)
  );
}

/**
 * The one declaration of what a valid threshold is, which #76's write and
 * `resolveClassificationBasis`'s read both go through.
 *
 * Unit-tested here rather than only where the layering is (the integration
 * suite), because it is the shape #76 will import: a value the write accepts
 * and the read rejects would be a municipality whose configured policy
 * silently does nothing.
 */
describe("a threshold value (#75, #76)", () => {
  it("accepts §40's own defaults and the ages either side of them", () => {
    for (const value of [0, 17, 18, 59, 60]) {
      expect(classificationThresholdValue.safeParse(value).success).toBe(true);
    }
  });

  it("refuses what a jsonb column can otherwise hold", () => {
    for (const value of ["eighteen", 17.5, -1, null, true, { age: 18 }, []]) {
      expect(classificationThresholdValue.safeParse(value).success).toBe(false);
    }
  });

  it("refuses an age older than the oldest recordable resident", () => {
    // Shared with the contract's own bound, so the two cannot disagree about
    // how old a person can be. Above it, a threshold would classify an entire
    // municipality into one group — a typo, not a policy.
    expect(
      classificationThresholdValue.safeParse(MAX_RESIDENT_AGE_YEARS).success,
    ).toBe(true);
    expect(
      classificationThresholdValue.safeParse(MAX_RESIDENT_AGE_YEARS + 1).success,
    ).toBe(false);
  });
});
