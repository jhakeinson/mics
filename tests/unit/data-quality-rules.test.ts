import { describe, expect, it } from "vitest";

import { calendarDaysBefore } from "@/modules/residents/calendar";
import {
  hasIncompleteAddress,
  INCOMPLETE_ADDRESS_LABEL,
  isBlankAddressField,
  RESIDENT_ADDRESS_FIELDS,
} from "@/modules/reports/incomplete-address";
import {
  IMPLAUSIBLE_AGE_YEARS,
  isSuspectDateOfBirth,
  PLACEHOLDER_DATES_OF_BIRTH,
  suspectDateOfBirth,
  suspectDateOfBirthRule,
  SUSPECT_DATE_REASONS,
  SUSPECT_DATE_REASON_LABELS,
} from "@/modules/reports/suspect-date-of-birth";

/**
 * #130's two data-quality rules, as pure functions and at their boundaries.
 *
 * **Both rules are *fixed*, and that is what this file is really pinning.**
 * §42's duplicate detection proposes and a human decides, with a score and a
 * tunable threshold behind it; neither of these rules is like that. A clerk
 * asked why their record is counted has to be answerable in one sentence, and
 * the sentence has to be the same one tomorrow — so the arms are exhaustive,
 * each is a plain comparison, and every boundary below is stated rather than
 * derived from the implementation.
 *
 * The other half of "one rule and not two spellings" is
 * `tests/integration/reports-data-quality.test.ts`, which asserts the SQL
 * agrees with these functions row for row. A unit test cannot reach that, and
 * SQL that merely looked similar is exactly how the two would drift.
 */

/** A day with nothing special about it, so a boundary is visibly a boundary. */
const TODAY = "2026-09-16";
const RULE = suspectDateOfBirthRule(TODAY);

describe("a date of birth cannot be missing, so `missing` means suspect", () => {
  it("accepts an ordinary date of birth", () => {
    expect(suspectDateOfBirth("1985-06-14", RULE)).toBeNull();
    expect(isSuspectDateOfBirth("1985-06-14", RULE)).toBe(false);
  });

  it("accepts today, which is not the future", () => {
    // A baby born this morning is registered this morning. The bound is
    // inclusive for that reason, and §78's calendar is why "today" here is the
    // Philippine day rather than the server's.
    expect(suspectDateOfBirth(TODAY, RULE)).toBeNull();
  });

  it("flags tomorrow", () => {
    expect(suspectDateOfBirth("2026-09-17", RULE)).toBe("FUTURE");
  });

  it("accepts somebody exactly at the plausible ceiling", () => {
    expect(suspectDateOfBirth(RULE.earliestPlausible, RULE)).toBeNull();
  });

  it(`flags a date implying an age past ${IMPLAUSIBLE_AGE_YEARS}`, () => {
    const older = calendarDaysBefore(RULE.earliestPlausible, 1);

    expect(suspectDateOfBirth(older, RULE)).toBe("IMPLAUSIBLY_OLD");
  });

  it("does not flag the municipality's centenarians", () => {
    // Deliberately generous: a report that listed every 101-year-old is a
    // report its readers learn to ignore.
    const centenarian = calendarDaysBefore(TODAY, Math.round(101 * 365.2425));

    expect(suspectDateOfBirth(centenarian, RULE)).toBeNull();
  });

  it.each(["1930-01-01", "1970-01-01", "1985-01-01", "2001-01-01"])(
    "flags 1 January of any year as a placeholder: %s",
    (day) => {
      expect(suspectDateOfBirth(day, RULE)).toBe("PLACEHOLDER");
    },
  );

  it("still flags 1900-01-01, by whichever arm reaches it first", () => {
    // The commonest placeholder of all, and on a 2026 calendar it is also past
    // the age ceiling — so it is reported as implausibly old rather than as a
    // placeholder. Both are true and the record is on the list either way,
    // which is what matters; the reason shown is the more certain one.
    expect(isSuspectDateOfBirth("1900-01-01", RULE)).toBe(true);
  });

  it.each(PLACEHOLDER_DATES_OF_BIRTH)(
    "flags the epoch-adjacent day %s, which the 1 January rule does not catch",
    (day) => {
      expect(day.endsWith("-01-01")).toBe(false);
      expect(suspectDateOfBirth(day, RULE)).toBe("PLACEHOLDER");
    },
  );

  it("does not flag 2 January, or 31 January", () => {
    // The pattern is the month *and* the day. A rule that caught all of
    // January would flag a twelfth of the municipality.
    expect(suspectDateOfBirth("1985-01-02", RULE)).toBeNull();
    expect(suspectDateOfBirth("1985-01-31", RULE)).toBeNull();
  });

  it("does not flag 1 February, or 1 December", () => {
    expect(suspectDateOfBirth("1985-02-01", RULE)).toBeNull();
    expect(suspectDateOfBirth("1985-12-01", RULE)).toBeNull();
  });

  it("prefers the most certain reason when a date has several", () => {
    // 1 January of a year beyond the ceiling is both a placeholder and
    // implausible. The order is the order a reader would reach for, and it is
    // stated rather than incidental.
    const ancient = "1800-01-01";

    expect(suspectDateOfBirth(ancient, RULE)).toBe("IMPLAUSIBLY_OLD");
  });

  it("labels every reason it can give", () => {
    // The record is total over the tuple, so this cannot fail without a compile
    // error first — asserted anyway because a blank label is what a reader
    // would see if the type were ever loosened.
    for (const reason of SUSPECT_DATE_REASONS) {
      expect(SUSPECT_DATE_REASON_LABELS[reason]).not.toBe("");
    }
  });

  it("moves with the day, and only with the day", () => {
    const tomorrow = suspectDateOfBirthRule("2026-09-17");

    expect(tomorrow.latestPlausible).toBe("2026-09-17");
    expect(tomorrow.earliestPlausible > RULE.earliestPlausible).toBe(true);
    expect(tomorrow.placeholders).toEqual(RULE.placeholders);
  });
});

describe("an incomplete address is a real emptiness", () => {
  const located = {
    purokSitio: "Purok 3",
    houseNumber: "12",
    street: "Rizal Street",
  };

  it("accepts a fully written address", () => {
    expect(hasIncompleteAddress(located)).toBe(false);
  });

  it.each(RESIDENT_ADDRESS_FIELDS)(
    "accepts an address carrying only %s, because each is optional by intent",
    (field) => {
      // The schema's own words: a purok is not universal, and a house on an
      // unnamed road still has a resident. A rule demanding all three would put
      // most of a rural municipality on a work list nobody opens.
      const only = {
        purokSitio: null,
        houseNumber: null,
        street: null,
        [field]: located[field],
      };

      expect(hasIncompleteAddress(only)).toBe(false);
    },
  );

  it("flags a record that locates the resident nowhere", () => {
    expect(
      hasIncompleteAddress({ purokSitio: null, houseNumber: null, street: null }),
    ).toBe(true);
  });

  it("treats blank and whitespace as empty, because they are one act", () => {
    expect(
      hasIncompleteAddress({ purokSitio: "", houseNumber: "   ", street: null }),
    ).toBe(true);
  });

  it.each([
    ["nothing", ""],
    ["a space", " "],
    ["a tab", "\t"],
    ["a newline", "\n"],
    ["a non-breaking space", "\u00a0"],
    ["a mixture", " \t\u00a0\n"],
  ])("counts a column holding %s as saying nothing", (_name, value) => {
    /*
      The whitespace set is named rather than left to `String.prototype.trim`
      because the SQL half is `btrim`, which strips ASCII spaces only unless it
      is given a set. A tab or a pasted non-breaking space is what a spreadsheet
      import leaves behind, and it is exactly the row this report exists to
      find — so the two halves have to agree about it.
      `tests/integration/reports-advanced.test.ts` asserts the database does.
    */
    expect(isBlankAddressField(value)).toBe(true);
  });

  it.each([["a digit", "7"], ["a letter", "a"], ["padded text", " 12 "]])(
    "counts a column holding %s as locating the resident",
    (_name, value) => {
      expect(isBlankAddressField(value)).toBe(false);
    },
  );

  it("counts a null column as saying nothing", () => {
    expect(isBlankAddressField(null)).toBe(true);
  });

  it("states the rule in the reader's words", () => {
    expect(INCOMPLETE_ADDRESS_LABEL).not.toBe("");
  });
});
