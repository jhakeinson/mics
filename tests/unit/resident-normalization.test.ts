import { describe, expect, it } from "vitest";

import { formatResidentCode } from "@/modules/residents/resident-code";
import {
  normalizeName,
  normalizePhone,
  normalizeResidentName,
} from "@/modules/residents/normalization";

/**
 * ADR-0007's rule, tested where it is pure (PRD §42, §51,
 * CODING_STANDARDS 8.1).
 *
 * These are the four differences the registry has to see through — accents,
 * punctuation, suffixes and the order the parts were written in — and each
 * case below is a pair of spellings a Philippine barangay actually produces.
 * The assertions are mostly *equality between two spellings* rather than
 * equality to a literal, because the literal is an implementation detail of
 * the normalization and the sameness is the requirement.
 */

describe("normalizeName (ADR-0007)", () => {
  it("sees through accents: Peña is Pena", () => {
    expect(normalizeName("Peña")).toBe(normalizeName("Pena"));
    expect(normalizeName("Peña")).toBe("pena");
    // The other diacritics a Spanish-descended Filipino name carries.
    expect(normalizeName("José Ángel Muñoz")).toBe(
      normalizeName("Jose Angel Munoz"),
    );
  });

  it("sees through punctuation, and keeps the token boundary it marked", () => {
    // The hyphen becomes a separator rather than nothing: deleting it would
    // give "delacruz", which no longer matches the spaced spelling.
    expect(normalizeName("Dela-Cruz")).toBe(normalizeName("Dela Cruz"));
    expect(normalizeName("O'Brien")).toBe(normalizeName("O Brien"));
    expect(normalizeName("St. Ana")).toBe(normalizeName("St Ana"));
    // And collapses whatever whitespace the punctuation left behind.
    expect(normalizeName("  Juan   Dela   Cruz  ")).toBe(
      normalizeName("Juan Dela Cruz"),
    );
  });

  it("sees through token order: Dela Cruz, Juan is Juan Dela Cruz", () => {
    expect(normalizeName("Dela Cruz, Juan")).toBe(normalizeName("Juan Dela Cruz"));
    expect(normalizeName("Juan Dela Cruz")).toBe("cruz dela juan");
  });

  it("sees through case", () => {
    expect(normalizeName("JUAN DELA CRUZ")).toBe(normalizeName("juan dela cruz"));
  });

  it("normalizes a suffix's spelling without discarding the suffix", () => {
    // The three ways a form spells the same suffix are one token…
    expect(normalizeName("Juan Dela Cruz Jr.")).toBe(
      normalizeName("Juan Dela Cruz JR"),
    );
    expect(normalizeName("Juan Dela Cruz Jr.")).toBe(
      normalizeName("Juan Dela Cruz jr"),
    );

    // …and the son is still not his father. Dropping the suffix would make
    // two people one record, which is the opposite of what §42 is for.
    expect(normalizeName("Juan Dela Cruz Jr.")).not.toBe(
      normalizeName("Juan Dela Cruz"),
    );
  });

  it("has nothing to say about an empty name", () => {
    expect(normalizeName("")).toBe("");
    expect(normalizeName("   ,.-  ")).toBe("");
  });
});

describe("normalizeResidentName", () => {
  it("folds the four identity fields into one value", () => {
    expect(
      normalizeResidentName({
        firstName: "Juan",
        middleName: "Santos",
        lastName: "Dela Cruz",
        suffix: "Jr.",
      }),
    ).toBe("cruz dela jr juan santos");
  });

  it("reaches the same value however the parts were split up", () => {
    // The same person entered by a clerk who put the maternal surname in the
    // middle-name box and one who did not split it at all.
    expect(
      normalizeResidentName({
        firstName: "Juan",
        middleName: "Santos",
        lastName: "Dela Cruz",
      }),
    ).toBe(
      normalizeResidentName({
        firstName: "Juan Santos",
        lastName: "Dela Cruz",
      }),
    );
  });

  it("treats an absent middle name and an absent suffix as contributing nothing", () => {
    const withNulls = normalizeResidentName({
      firstName: "Maria",
      middleName: null,
      lastName: "Reyes",
      suffix: null,
    });

    expect(withNulls).toBe(
      normalizeResidentName({ firstName: "Maria", lastName: "Reyes" }),
    );
    expect(withNulls).toBe("maria reyes");
  });
});

describe("normalizePhone", () => {
  it("reaches one value from every way a Filipino writes their mobile number", () => {
    const canonical = "09171234567";

    expect(normalizePhone("0917 123 4567")).toBe(canonical);
    expect(normalizePhone("0917-123-4567")).toBe(canonical);
    expect(normalizePhone("(0917) 1234567")).toBe(canonical);
    expect(normalizePhone("+63 917 123 4567")).toBe(canonical);
    expect(normalizePhone("63 917 123 4567")).toBe(canonical);
    // Written without the trunk prefix, which is how it appears beside a
    // country code on a printed form.
    expect(normalizePhone("917 123 4567")).toBe(canonical);
  });

  it("keeps a landline as its digits rather than inventing an area code", () => {
    expect(normalizePhone("(048) 434-1234")).toBe("0484341234");
  });

  it("is null for everything that holds no number", () => {
    // The three ways a form's cleared field arrives, and the one way a
    // repository's optional column does.
    expect(normalizePhone("")).toBeNull();
    expect(normalizePhone("   ")).toBeNull();
    expect(normalizePhone("n/a")).toBeNull();
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });
});

describe("formatResidentCode (ADR-0003, §43)", () => {
  it("is §43's own spelling, zero-padded so codes sort and read alike", () => {
    expect(formatResidentCode(1)).toBe("RES-000001");
    expect(formatResidentCode(123)).toBe("RES-000123");
    expect(formatResidentCode(999_999)).toBe("RES-999999");
  });

  it("grows a digit rather than wrapping, so no registration is ever refused over it", () => {
    expect(formatResidentCode(1_000_000)).toBe("RES-1000000");
  });
});
