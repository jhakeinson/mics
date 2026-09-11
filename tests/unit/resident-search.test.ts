import { describe, expect, it } from "vitest";

import { RESIDENT_CONTACT_PERMISSION } from "@/modules/residents/contact";
import { normalizeName } from "@/modules/residents/normalization";
import {
  MAX_RESIDENT_SEARCH_LENGTH,
  parseResidentSearch,
  RESIDENT_NAME_SIMILARITY_THRESHOLD,
  type ResidentSearch,
} from "@/modules/residents/search";

/**
 * §51's term, read (PRD §51, §43, §39; ADR-0007, CODING_STANDARDS 8.1; #78).
 *
 * The guess this file tests is the one a staff member never makes: they type
 * what the resident said, and the server decides whether that was a code, a
 * date, a number or a name. Every wrong guess is a search that finds the wrong
 * person or nobody, so the shapes are asserted one at a time and — more
 * importantly — **against each other**: the readings overlap, and the
 * `describe` at the bottom is about the order they are tried in rather than
 * about any one of them.
 *
 * Pure, so none of this needs a database. What the readings then *do* to real
 * rows — that "Peña" finds "Pena" through `pg_trgm`, that a barangay user's
 * search stays inside their barangay — is
 * `tests/integration/resident-search.test.ts`'s, because it is a claim about
 * PostgreSQL and not about this function.
 */

/** A caller who holds §21.3's `org:resident:update`, and one who does not. */
const PERMITTED = { mayMatchMobileNumber: true };
const REFUSED = { mayMatchMobileNumber: false };

const read = (term: string, options = PERMITTED): ResidentSearch =>
  parseResidentSearch(term, options);

/**
 * The same reading, narrowed to the kind it is asserted to be.
 *
 * The union is closed, so reading `dateOfBirth` off it needs the narrowing
 * anyway — and doing it through the assertion means a term that took the wrong
 * path fails on *which* path rather than on a missing property.
 */
function readAs<Kind extends ResidentSearch["kind"]>(
  kind: Kind,
  term: string,
  options = PERMITTED,
): Extract<ResidentSearch, { kind: Kind }> {
  const parsed = read(term, options);

  expect(parsed.kind, term).toBe(kind);

  return parsed as Extract<ResidentSearch, { kind: Kind }>;
}

describe("§43's resident code", () => {
  it("reads the code off a card, however it was written down", () => {
    // One search, four spellings: the column holds the padded form, so the
    // parse pads (ADR-0003, §51's "reasonable formatting differences").
    for (const term of [
      "RES-000123",
      "res-000123",
      "RES123",
      "res 123",
      "RES-123",
    ]) {
      expect(read(term), term).toEqual({
        kind: "RESIDENT_CODE",
        residentCode: "RES-000123",
      });
    }
  });

  it("keeps a code wider than six digits rather than truncating one", () => {
    // A municipality that outgrows the padding keeps counting, and the search
    // has to follow the allocator rather than the display width.
    expect(read("RES-1234567")).toEqual({
      kind: "RESIDENT_CODE",
      residentCode: "RES-1234567",
    });
  });

  it("leaves a prefix with no number to the text path", () => {
    // "Res" is also the start of a surname; only a prefix *and* a number is a
    // code.
    expect(read("RES-").kind).toBe("TEXT");
    expect(read("Reston").kind).toBe("TEXT");
  });
});

describe("§39's date of birth", () => {
  it("reads the ISO date the registry itself prints", () => {
    expect(read("1990-01-15")).toEqual({
      kind: "DATE_OF_BIRTH",
      dateOfBirth: "1990-01-15",
    });
    // Unpadded, and with the other separator, are the same day.
    expect(readAs("DATE_OF_BIRTH", "1990-1-5").dateOfBirth).toBe("1990-01-05");
    expect(readAs("DATE_OF_BIRTH", "1990/01/15").dateOfBirth).toBe("1990-01-15");
  });

  it("reads the month-first date a Philippine form asks for", () => {
    // `03/09/1990` is the ninth of March, which is how a PSA form and the
    // templates this registry replaces print it.
    expect(read("03/09/1990")).toEqual({
      kind: "DATE_OF_BIRTH",
      dateOfBirth: "1990-03-09",
    });
    expect(readAs("DATE_OF_BIRTH", "3-9-1990").dateOfBirth).toBe("1990-03-09");
  });

  it("refuses a day that does not exist, rather than searching for it", () => {
    // Each of these would otherwise be a query that returns nothing while
    // looking like it searched a date. They fall through to text instead.
    for (const term of [
      "2015-02-30",
      "1990-02-29",
      "1990-13-01",
      "13/32/1990",
    ]) {
      expect(read(term).kind, term).toBe("TEXT");
    }

    // And the leap year that *is* one is a date.
    expect(read("1992-02-29").kind).toBe("DATE_OF_BIRTH");
  });
});

describe("§51's mobile number, where permitted", () => {
  it("canonicalizes a number the way the column was written", () => {
    // One person's one number, in the four shapes a form and a phone produce
    // (ADR-0007).
    for (const term of [
      "09171234567",
      "0917-123-4567",
      "+63 917 123 4567",
      "(0917) 1234567",
      "9171234567",
    ]) {
      expect(read(term), term).toEqual({
        kind: "MOBILE_NUMBER",
        normalizedPhone: "09171234567",
      });
    }
  });

  it("matches nothing at all for a caller who may not read the column", () => {
    // Not a text search — `NO_MATCH`. The alternative would match nothing
    // today and something the day a resident is registered with digits in a
    // name field, which is a caller confirming a number they may not see
    // (§51, CODING_STANDARDS 7.2).
    expect(read("09171234567", REFUSED)).toEqual({ kind: "NO_MATCH" });
    expect(read("+63 917 123 4567", REFUSED).kind).toBe("NO_MATCH");
  });

  it("is the same grant that puts a number on a payload", () => {
    // Seeing a number and establishing one by typing it are one disclosure, so
    // they are one constant — `maySeeMobileNumber` reads this too (§21.3).
    expect(RESIDENT_CONTACT_PERMISSION).toBe("org:resident:update");
  });

  it("leaves a short run of digits to the text path, permitted or not", () => {
    // `123` is a house number far more often than anything else, so it
    // reaches the address rather than being read as a number nobody has —
    // and a caller who may not search numbers is not refused an address.
    for (const options of [PERMITTED, REFUSED]) {
      expect(read("123", options).kind).toBe("TEXT");
      expect(read("45", options).kind).toBe("TEXT");
    }
  });
});

describe("a name or an address", () => {
  it("normalizes a name exactly as the column was written (ADR-0007)", () => {
    // The same function that wrote `normalized_name`, which is the whole
    // reason "Peña" finds "Pena": a second normalization here would stop
    // matching rows the first one wrote.
    expect(readAs("TEXT", "Peña").normalizedName).toBe(normalizeName("Peña"));
    expect(readAs("TEXT", "Peña").normalizedName).toBe("pena");
    // Token order is gone on both sides, so a surname-first name and the same
    // name the other way round are one term.
    expect(readAs("TEXT", "Dela Cruz, Juan").normalizedName).toBe("cruz dela juan");
    expect(readAs("TEXT", "Juan Dela Cruz").normalizedName).toBe("cruz dela juan");
  });

  it("carries the term as an address pattern as well as a name", () => {
    // Both, because the term says nothing about which it is: "Rizal" may be
    // the surname or the street.
    expect(read("Rizal")).toEqual({
      kind: "TEXT",
      normalizedName: "rizal",
      addressPattern: "%Rizal%",
    });
  });

  it("collapses whitespace in the pattern, which the columns do not carry", () => {
    expect(readAs("TEXT", "  Rizal    Street  ").addressPattern).toBe(
      "%Rizal Street%",
    );
  });

  it("escapes what LIKE would read as syntax", () => {
    // Unescaped, `%` would be a search for every resident with an address —
    // a term *widening* the row set, which is the one thing §78 says a term
    // must never do.
    expect(readAs("TEXT", "100%").addressPattern).toBe("%100\\%%");
    expect(readAs("TEXT", "abc_def").addressPattern).toBe("%abc\\_def%");
    // Backslash first, so `\%` cannot be assembled out of two substitutions.
    expect(readAs("TEXT", "cat\\dog").addressPattern).toBe("%cat\\\\dog%");
  });

  it("leaves the address out of a term the index cannot narrow by", () => {
    // `pg_trgm` extracts only the trigrams a pattern fully determines, and it
    // treats anything that is not a letter or a digit as a word boundary — so
    // `%ab%` and `%a b%` determine none and the scan reads the whole index and
    // rechecks every row it names (§82, §83). Such a term searches names,
    // where `%` compares whole values and the index still narrows.
    expect(readAs("TEXT", "ab")).toEqual({
      kind: "TEXT",
      normalizedName: "ab",
      addressPattern: null,
    });
    expect(readAs("TEXT", "a").addressPattern).toBeNull();
    expect(readAs("TEXT", "a b").addressPattern).toBeNull();
    expect(readAs("TEXT", "St.").addressPattern).toBeNull();

    // A run of three is enough, and it does not have to be the whole term:
    // "12 Rizal" is an address search because "Rizal" is.
    expect(readAs("TEXT", "abc").addressPattern).toBe("%abc%");
    expect(readAs("TEXT", "123").addressPattern).toBe("%123%");
    expect(readAs("TEXT", "12 Rizal").addressPattern).toBe("%12 Rizal%");
  });

  it("cannot widen the row set with a term that normalizes to nothing", () => {
    // Punctuation only: there is no name left to be similar to and no word for
    // the address index to narrow by, so both halves of the text reading are
    // empty — and the query is left matching nothing rather than carrying a
    // bare `%%` that would match every address there is.
    for (const term of ["!!!", "!", "--", "   ---   "]) {
      expect(readAs("TEXT", term), term).toEqual({
        kind: "TEXT",
        normalizedName: "",
        addressPattern: null,
      });
    }
  });
});

describe("which reading wins, when a term could be two things", () => {
  it("prefers the exact readings, most specific first", () => {
    // Each of these is genuinely ambiguous, and the order the parse tries the
    // shapes in is what settles it. A change of order breaks exactly this.
    const readings: readonly [string, ResidentSearch["kind"]][] = [
      // Eight digits and punctuation — a phone number's shape, and a date.
      ["1990-01-15", "DATE_OF_BIRTH"],
      // Digits — an address fragment's shape, and a code.
      ["RES-000001", "RESIDENT_CODE"],
      // Eleven digits — a number, not an address fragment.
      ["09171234567", "MOBILE_NUMBER"],
      // A year on its own is none of them.
      ["2015", "TEXT"],
    ];

    for (const [term, kind] of readings) {
      expect(read(term).kind, term).toBe(kind);
    }
  });

  it("always answers, whatever it is given", () => {
    // The text path is the fallback and cannot fail, which is what lets the
    // contract above it treat any non-empty term as searchable
    // (CODING_STANDARDS 2.1).
    for (const term of [
      "",
      "   ",
      "—",
      "🙂",
      "0",
      "a".repeat(MAX_RESIDENT_SEARCH_LENGTH),
    ]) {
      expect(() => read(term), JSON.stringify(term)).not.toThrow();
    }
  });
});

describe("the similarity cutoff (ADR-0007)", () => {
  it("starts at pg_trgm's own default, so the predicate and the constant agree", () => {
    // The value `%` applies on an unconfigured PostgreSQL. That the deployed
    // database still agrees with it is asserted against the real server in
    // `tests/integration/resident-search.test.ts`, because it is a fact about
    // the database rather than about this file.
    expect(RESIDENT_NAME_SIMILARITY_THRESHOLD).toBe(0.3);
  });
});
