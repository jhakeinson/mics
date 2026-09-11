import { describe, expect, it } from "vitest";

import {
  DEFAULT_DUPLICATE_SCORING,
  DEFAULT_DUPLICATE_THRESHOLD,
  DEFAULT_DUPLICATE_WEIGHTS,
  type DuplicateScoringConfiguration,
} from "@/modules/duplicates/configuration";
import {
  DUPLICATE_CANDIDATE_FETCH_LIMIT,
  DUPLICATE_SIGNALS,
  MAX_DUPLICATE_CANDIDATES,
  type DuplicateSignal,
} from "@/modules/duplicates/contract";
import { duplicatePair } from "@/modules/duplicates/pair";
import { scoreDuplicate, type DuplicateSubject } from "@/modules/duplicates/scoring";
import { nameSimilarity, trigrams } from "@/modules/duplicates/trigram";
import { RESIDENT_NAME_SIMILARITY_THRESHOLD } from "@/modules/residents/search";

/**
 * §42's scoring, tested where it is pure (PRD §42, §44; #92,
 * CODING_STANDARDS 8.1).
 *
 * No database and no request: the rule that decides whether two records are
 * the same person takes two sets of details and a configuration, and the whole
 * of it can be exercised from here. What the *query* fetches to score is
 * `tests/integration/duplicate-detection.test.ts`'s, and so is the check that
 * this file's trigram similarity agrees with PostgreSQL's.
 */

/**
 * The resident every case below is a variation on: §39's five required fields
 * and nothing optional.
 *
 * No middle name and no address on purpose. A case about the strong signals
 * has to be able to disagree about everything else, and §42's supporting
 * signals never fire on a detail neither record has — so this fixture is the
 * one from which "these three signals and no others" is a sentence that can be
 * written.
 */
const JUAN: DuplicateSubject = {
  firstName: "Juan",
  middleName: null,
  lastName: "Dela Cruz",
  dateOfBirth: "1990-05-12",
  sex: "MALE",
  barangayId: "barangay-one",
};

const OTHER_BARANGAY = "barangay-two";

const scoreOf = (
  other: Partial<DuplicateSubject>,
  subject: Partial<DuplicateSubject> = {},
  configuration: DuplicateScoringConfiguration = DEFAULT_DUPLICATE_SCORING,
) => scoreDuplicate({ ...JUAN, ...subject }, { ...JUAN, ...other }, configuration);

const firedSignals = (other: Partial<DuplicateSubject>, subject: Partial<DuplicateSubject> = {}) =>
  scoreOf(other, subject).signals.map((match) => match.signal);

describe("the configuration §42's weights are declared in", () => {
  it("gives every declared signal a weight, and no weight a missing signal", () => {
    expect(Object.keys(DEFAULT_DUPLICATE_WEIGHTS).sort()).toEqual(
      [...DUPLICATE_SIGNALS].sort(),
    );
  });

  /**
   * The property the *retrieval* query depends on, and the reason it is
   * allowed to narrow by the name alone. A configuration where the supporting
   * signals could carry a match on their own would be one where the rows that
   * would have scored were never fetched — detection quietly missing
   * duplicates with nothing failing (`findSimilarResidents`).
   */
  it("cannot reach the threshold without a name signal (the retrieval query depends on it)", () => {
    const withoutName = DUPLICATE_SIGNALS.filter(
      (signal) => signal !== "NAME_EXACT" && signal !== "NAME_SIMILAR",
    )
      // The tiers are exclusive, so the best a nameless pair can do counts the
      // stronger of each pair once.
      .filter((signal) => signal !== "DATE_OF_BIRTH_TRANSPOSED")
      .reduce((total, signal) => total + DEFAULT_DUPLICATE_WEIGHTS[signal], 0);

    expect(withoutName).toBeLessThan(DEFAULT_DUPLICATE_THRESHOLD);
  });

  /**
   * ADR-0007's coherence, as the one number it comes down to: the scorer must
   * not accept a name the retrieval query would never have fetched. Raising
   * the query's floor without raising this one is the edit this catches.
   */
  it("never scores a name the query would not have returned (ADR-0007)", () => {
    expect(DEFAULT_DUPLICATE_SCORING.nameSimilarityFloor).toBeGreaterThanOrEqual(
      RESIDENT_NAME_SIMILARITY_THRESHOLD,
    );
  });

  /**
   * The query can only order by name similarity; the score is a different
   * quantity, and an exact name with a transposed birth date outscores a
   * closer name that agrees on nothing else. Fetching only as many rows as the
   * dialog shows would cut by the wrong measure and drop the better candidate
   * before it was ever weighed.
   */
  it("fetches more rows than it shows, because similarity is not the score", () => {
    expect(DUPLICATE_CANDIDATE_FETCH_LIMIT).toBeGreaterThan(MAX_DUPLICATE_CANDIDATES);
  });
});

describe("an exact match on §42's strong signals", () => {
  it("scores above the threshold with nothing else agreeing", () => {
    // The one supporting signal two bare records can agree on is the sex, so
    // it is the one the fixture makes differ.
    const score = scoreOf({ sex: "FEMALE" });

    expect(score.score).toBe(
      DEFAULT_DUPLICATE_WEIGHTS.NAME_EXACT +
        DEFAULT_DUPLICATE_WEIGHTS.DATE_OF_BIRTH_EXACT +
        DEFAULT_DUPLICATE_WEIGHTS.BARANGAY,
    );
    expect(score.score).toBeGreaterThan(DEFAULT_DUPLICATE_THRESHOLD);
    expect(score.reachedThreshold).toBe(true);
  });

  it("names exactly the signals that fired, and no others", () => {
    expect(firedSignals({ sex: "FEMALE" })).toEqual([
      "NAME_EXACT",
      "DATE_OF_BIRTH_EXACT",
      "BARANGAY",
    ]);
  });

  it("carries the threshold it was measured against", () => {
    expect(scoreOf({}).threshold).toBe(DEFAULT_DUPLICATE_THRESHOLD);
  });
});

describe("each supporting signal", () => {
  /**
   * One case per supporting signal, and each asserts the *difference* the
   * signal made rather than a total — which is what "moves the score by its
   * documented weight" means, and what stays true when another weight moves.
   */
  const supporting: Array<
    [DuplicateSignal, Partial<DuplicateSubject>, Partial<DuplicateSubject>, Partial<DuplicateSubject>]
  > = [
    ["SEX", { sex: "MALE" }, { sex: "MALE" }, { sex: "FEMALE" }],
    /**
     * The middle name is the one supporting signal that cannot be varied on
     * its own: it is also a token of the normalized name, so changing it would
     * move the name tier by 15 as well. Both records here carry a surname the
     * subject's is *similar* to, so the name tier is `NAME_SIMILAR` either way
     * and the middle name is the only thing that moves.
     */
    [
      "MIDDLE_NAME",
      { middleName: "Santos" },
      { middleName: "Santos", lastName: "Dela Cruzat" },
      { middleName: "Reyes", lastName: "Dela Cruzat" },
    ],
    [
      "MOBILE_NUMBER",
      { mobileNumber: "+63 917 123 4567" },
      { mobileNumber: "+63 917 123 4567" },
      { mobileNumber: "09181234567" },
    ],
    ["HOUSE_NUMBER", { houseNumber: "123" }, { houseNumber: "123" }, { houseNumber: "456" }],
    ["PUROK_SITIO", { purokSitio: "Purok 4" }, { purokSitio: "Purok 4" }, { purokSitio: "Purok 5" }],
    [
      "ADDRESS",
      { street: "Rizal Street" },
      { street: "Rizal Street" },
      { street: "Bonifacio Street" },
    ],
  ];

  it.each(supporting)(
    "%s moves the score by exactly its weight",
    (signal, subject, agreeing, differing) => {
    // The subject is fixed across both runs; only the other record moves, so
    // nothing but this one signal changes.
    const matched = scoreOf(agreeing, subject);
    const unmatched = scoreOf(differing, subject);

    expect(matched.score - unmatched.score).toBe(DEFAULT_DUPLICATE_WEIGHTS[signal]);
    expect(matched.signals.map((match) => match.signal)).toContain(signal);
    expect(unmatched.signals.map((match) => match.signal)).not.toContain(signal);
    },
  );

  it("reports what each contributed, so the reasons are the arithmetic", () => {
    const score = scoreOf({ mobileNumber: "0917 123 4567" }, { mobileNumber: "+639171234567" });

    expect(score.signals).toContainEqual({
      signal: "MOBILE_NUMBER",
      contribution: DEFAULT_DUPLICATE_WEIGHTS.MOBILE_NUMBER,
    });
    expect(score.signals.reduce((total, match) => total + match.contribution, 0)).toBe(
      score.score,
    );
  });

  /**
   * §39 makes these fields optional because a clerk is not always told. Two
   * records the registry knows nothing about do not agree — treating an
   * absence as a match would hand every sparsely-filled record a free signal
   * against every other.
   */
  it("does not fire when the detail is absent from both records", () => {
    expect(firedSignals({ purokSitio: null }, { purokSitio: undefined })).not.toContain(
      "PUROK_SITIO",
    );
    expect(firedSignals({ mobileNumber: "" }, { mobileNumber: null })).not.toContain(
      "MOBILE_NUMBER",
    );
  });

  /**
   * The limitation the Phase 6 handoff warns about belongs to address
   * *search*, not to detection: by the time this runs the rows are in hand, so
   * both sides go through ADR-0007's normalization and "Peña St" matches "Pena
   * St".
   */
  it("normalizes both sides of an address, accents and all", () => {
    expect(firedSignals({ street: "Peña Street" }, { street: "PENA  STREET." })).toContain(
      "ADDRESS",
    );
  });
});

describe("two genuinely different people with similar names", () => {
  /**
   * The case that sets the threshold: neighbours whose surnames are close,
   * sharing a barangay, a sex and an address, born on different days.
   */
  it("score below the threshold even sharing a barangay, a sex and an address", () => {
    const score = scoreOf(
      {
        firstName: "Juana",
        lastName: "Dela Cruzat",
        dateOfBirth: "1974-11-03",
        street: "Rizal Street",
        houseNumber: "12",
        purokSitio: "Purok 4",
      },
      { street: "Rizal Street", houseNumber: "12", purokSitio: "Purok 4" },
    );

    expect(score.signals.map((match) => match.signal)).toContain("NAME_SIMILAR");
    expect(score.score).toBeLessThan(DEFAULT_DUPLICATE_THRESHOLD);
    expect(score.reachedThreshold).toBe(false);
  });

  it("score nothing at all for a name that is not close", () => {
    expect(
      firedSignals({ firstName: "Maria", lastName: "Bautista" }),
    ).not.toContain("NAME_SIMILAR");
  });
});

describe("the errors a duplicate is usually made of", () => {
  /**
   * ADR-0007 sorts the tokens of all four identity fields, so this needs no
   * rule of its own — which is the point of asserting it here rather than
   * trusting it.
   */
  it("catches a swapped first and last name as an exact name match", () => {
    const swapped = scoreOf({ firstName: "Dela Cruz", lastName: "Juan" });

    expect(swapped.signals.map((match) => match.signal)).toContain("NAME_EXACT");
    expect(swapped.reachedThreshold).toBe(true);
  });

  it("catches transposed birth-date digits, and warns about the pair", () => {
    // 1990-05-12 keyed as 1990-05-21: the last two digits swapped. The sex
    // differs so the three signals below are the whole list.
    const transposed = scoreOf({ dateOfBirth: "1990-05-21", sex: "FEMALE" });

    expect(transposed.signals.map((match) => match.signal)).toEqual([
      "NAME_EXACT",
      "DATE_OF_BIRTH_TRANSPOSED",
      "BARANGAY",
    ]);
    expect(transposed.score).toBeGreaterThanOrEqual(DEFAULT_DUPLICATE_THRESHOLD);
    expect(transposed.reachedThreshold).toBe(true);
  });

  it("catches a day and a month read the other way round", () => {
    expect(firedSignals({ dateOfBirth: "1990-12-05" })).toContain(
      "DATE_OF_BIRTH_TRANSPOSED",
    );
  });

  /**
   * The direction that matters more: a transposition preserves the digits and
   * disturbs their order. One digit *differing* is two people born a year
   * apart, which is exactly what a birth date is there to separate.
   */
  it("does not read a different year as a transposition", () => {
    expect(firedSignals({ dateOfBirth: "1991-05-12" })).not.toContain(
      "DATE_OF_BIRTH_TRANSPOSED",
    );
    expect(firedSignals({ dateOfBirth: "1991-05-12" })).not.toContain(
      "DATE_OF_BIRTH_EXACT",
    );
  });

  it("warns across barangays, because the barangay is a signal and not a filter", () => {
    const elsewhere = scoreOf({ barangayId: OTHER_BARANGAY });

    expect(elsewhere.signals.map((match) => match.signal)).not.toContain("BARANGAY");
    expect(elsewhere.reachedThreshold).toBe(true);
  });
});

describe("the misspelling the threshold is set for", () => {
  it("warns about a near name with the same birth date in the same barangay", () => {
    const score = scoreOf({ firstName: "Jaun", sex: "FEMALE" });

    expect(score.signals.map((match) => match.signal)).toEqual([
      "NAME_SIMILAR",
      "DATE_OF_BIRTH_EXACT",
      "BARANGAY",
    ]);
    expect(score.score).toBe(DEFAULT_DUPLICATE_THRESHOLD);
    // At the threshold is a match: the cutoff is the lowest score worth
    // warning about, so `>` would make the documented number one that never
    // fires.
    expect(score.reachedThreshold).toBe(true);
  });
});

describe("the score as a function of its two arguments", () => {
  it("is the same whichever record is the subject", () => {
    const other: Partial<DuplicateSubject> = {
      firstName: "Jaun",
      dateOfBirth: "1990-05-21",
      street: "Rizal Street",
      mobileNumber: "09171234567",
    };

    const forwards = scoreDuplicate(JUAN, { ...JUAN, ...other }, DEFAULT_DUPLICATE_SCORING);
    const backwards = scoreDuplicate({ ...JUAN, ...other }, JUAN, DEFAULT_DUPLICATE_SCORING);

    expect(backwards).toEqual(forwards);
  });

  it("reads every number from the configuration it was handed, not from a literal", () => {
    // Every weight doubled and the threshold with it: a scorer holding a
    // literal would answer the same as the default and fail here, which is
    // what makes #98 a small ticket.
    const doubled: DuplicateScoringConfiguration = {
      ...DEFAULT_DUPLICATE_SCORING,
      weights: Object.fromEntries(
        DUPLICATE_SIGNALS.map((signal) => [signal, DEFAULT_DUPLICATE_WEIGHTS[signal] * 2]),
      ) as Record<DuplicateSignal, number>,
      threshold: DEFAULT_DUPLICATE_THRESHOLD * 2,
    };

    expect(scoreOf({}, {}, doubled).score).toBe(scoreOf({}).score * 2);
    expect(scoreOf({}, {}, doubled).threshold).toBe(DEFAULT_DUPLICATE_THRESHOLD * 2);
  });

  it("stops firing the similar-name signal when the floor is raised", () => {
    const strict: DuplicateScoringConfiguration = {
      ...DEFAULT_DUPLICATE_SCORING,
      nameSimilarityFloor: 0.99,
    };

    expect(
      scoreOf({ firstName: "Jaun" }, {}, strict).signals.map((match) => match.signal),
    ).not.toContain("NAME_SIMILAR");
  });
});

describe("the pair a candidate is stored under", () => {
  const one = "0192f0e1-4c2a-7f3b-8a11-000000000001";
  const other = "0192f0e1-4c2a-7f3b-8a11-000000000002";

  it("is the same whichever direction it is built from", () => {
    expect(duplicatePair(one, other)).toEqual(duplicatePair(other, one));
  });

  it("puts the smaller id first, which is what the table's CHECK requires", () => {
    expect(duplicatePair(other, one)).toEqual({
      residentAId: one,
      residentBId: other,
    });
  });
});

describe("the trigram similarity the name signal is graded on", () => {
  /**
   * `pg_trgm` pads each word with two leading spaces and one trailing space.
   * The integration suite compares this implementation against PostgreSQL's
   * own `similarity()`; this pins the shape it is derived from.
   */
  it("pads a word the way pg_trgm does", () => {
    expect([...trigrams("word")].sort()).toEqual(
      ["  w", " wo", "wor", "ord", "rd "].sort(),
    );
  });

  it("is 1 for identical names and 0 when there is nothing to compare", () => {
    expect(nameSimilarity("cruz dela juan", "cruz dela juan")).toBe(1);
    expect(nameSimilarity("", "cruz dela juan")).toBe(0);
    expect(nameSimilarity("", "")).toBe(0);
  });

  it("is symmetric", () => {
    expect(nameSimilarity("cruz dela juan", "cruz dela jaun")).toBe(
      nameSimilarity("cruz dela jaun", "cruz dela juan"),
    );
  });
});
