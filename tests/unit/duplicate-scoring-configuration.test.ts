import { describe, expect, it } from "vitest";

import {
  DEFAULT_DUPLICATE_SCORING,
  DEFAULT_DUPLICATE_WEIGHTS,
  duplicateScoringInput,
  duplicateThresholdValue,
  duplicateWeightValue,
  maximumDuplicateScore,
  nameSimilarityFloorValue,
  unreachableDuplicateThreshold,
  MAX_DUPLICATE_THRESHOLD,
  MAX_DUPLICATE_WEIGHT,
  UNREACHABLE_THRESHOLD_FIELD,
  UNREACHABLE_THRESHOLD_MESSAGE,
  type DuplicateScoringInput,
} from "@/modules/duplicates/configuration";
import { DUPLICATE_SIGNALS } from "@/modules/duplicates/contract";
import { scoreDuplicate } from "@/modules/duplicates/scoring";
import {
  duplicateScoringSeeds,
  duplicateWeightSetting,
  DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING,
  DUPLICATE_SCORING_SETTINGS,
  DUPLICATE_THRESHOLD_SETTING,
} from "@/modules/duplicates/scoring-settings";
import { RESIDENT_NAME_SIMILARITY_THRESHOLD } from "@/modules/residents/search";

/**
 * What a tunable §42 number may be, and what it may not (PRD §42, §58; #98).
 *
 * A unit test because every rule here is pure: the same schemas parse a stored
 * `jsonb` row on the read path and an administrator's submission on the write
 * path, which is what keeps a value the write accepted and the read rejects —
 * a municipality whose configured tuning silently does nothing — from
 * existing (CODING_STANDARDS 2.4, 8.1). The layering itself needs rows and is
 * in `tests/integration/duplicate-scoring-settings.test.ts`.
 */

const valid: DuplicateScoringInput = {
  weights: { ...DEFAULT_DUPLICATE_WEIGHTS },
  threshold: DEFAULT_DUPLICATE_SCORING.threshold,
  nameSimilarityFloor: DEFAULT_DUPLICATE_SCORING.nameSimilarityFloor,
};

describe("what a weight may be", () => {
  it("refuses a value that is not a number", () => {
    for (const value of ["45", null, true, {}, [], Number.NaN]) {
      expect(duplicateWeightValue.safeParse(value).success).toBe(false);
    }
  });

  it("refuses a fraction, because a score is a sum that has to be exact", () => {
    expect(duplicateWeightValue.safeParse(4.5).success).toBe(false);
  });

  it("refuses a negative weight, which would let an agreeing field lower a score", () => {
    expect(duplicateWeightValue.safeParse(-1).success).toBe(false);
  });

  it("accepts nothing above the ceiling a typo would land beyond", () => {
    expect(duplicateWeightValue.safeParse(MAX_DUPLICATE_WEIGHT).success).toBe(true);
    expect(duplicateWeightValue.safeParse(MAX_DUPLICATE_WEIGHT + 1).success).toBe(false);
  });

  it("accepts a signal switched off outright", () => {
    expect(duplicateWeightValue.safeParse(0).success).toBe(true);
  });
});

describe("what the cutoff may be", () => {
  it("refuses a value that is not a whole number", () => {
    expect(duplicateThresholdValue.safeParse("70").success).toBe(false);
    expect(duplicateThresholdValue.safeParse(70.5).success).toBe(false);
    expect(duplicateThresholdValue.safeParse(-1).success).toBe(false);
  });

  it("stops at the most any configuration could score", () => {
    expect(duplicateThresholdValue.safeParse(MAX_DUPLICATE_THRESHOLD).success).toBe(true);
    expect(duplicateThresholdValue.safeParse(MAX_DUPLICATE_THRESHOLD + 1).success).toBe(false);
  });
});

describe("what the name floor may be", () => {
  /**
   * §98's "a threshold outside the range `pg_trgm` similarity can produce is
   * refused rather than stored", asserted at both ends of that range.
   */
  it("refuses a value no similarity can take", () => {
    expect(nameSimilarityFloorValue.safeParse(-0.1).success).toBe(false);
    expect(nameSimilarityFloorValue.safeParse(1.01).success).toBe(false);
    expect(nameSimilarityFloorValue.safeParse("0.3").success).toBe(false);
  });

  /**
   * The tighter bound, and the load-bearing one: below the query's own floor
   * the scorer would be accepting names it was never handed rows for.
   */
  it("refuses a floor the retrieval query would never have fetched", () => {
    expect(
      nameSimilarityFloorValue.safeParse(RESIDENT_NAME_SIMILARITY_THRESHOLD - 0.01).success,
    ).toBe(false);
    expect(nameSimilarityFloorValue.safeParse(RESIDENT_NAME_SIMILARITY_THRESHOLD).success).toBe(
      true,
    );
    expect(nameSimilarityFloorValue.safeParse(1).success).toBe(true);
  });
});

describe("the whole set", () => {
  it("accepts §42's compiled-in numbers, which the read path must never refuse", () => {
    expect(duplicateScoringInput.safeParse(valid).success).toBe(true);
  });

  it("refuses a submission naming only some of the weights", () => {
    const partial = { ...DEFAULT_DUPLICATE_WEIGHTS } as Record<string, number>;

    delete partial.NAME_EXACT;

    expect(duplicateScoringInput.safeParse({ ...valid, weights: partial }).success).toBe(false);
  });

  it("refuses a weight for something that is not one of §42's signals", () => {
    expect(
      duplicateScoringInput.safeParse({
        ...valid,
        weights: { ...DEFAULT_DUPLICATE_WEIGHTS, FAVOURITE_COLOUR: 10 },
      }).success,
    ).toBe(false);
  });

  it("strips a municipality a caller tried to name", () => {
    const parsed = duplicateScoringInput.parse({
      ...valid,
      municipalityId: "00000000-0000-7000-8000-000000000000",
    });

    expect(parsed).not.toHaveProperty("municipalityId");
  });
});

describe("a cutoff nothing could reach", () => {
  /**
   * 112, and not the 160 the eleven weights add up to: §42's name and birth
   * date each have two tiers and `scoreDuplicate` fires at most one of each.
   * It is the number `DEFAULT_DUPLICATE_THRESHOLD` argues 70 out of.
   */
  it("totals §42's defaults at the number their argument claims", () => {
    expect(maximumDuplicateScore(DEFAULT_DUPLICATE_WEIGHTS)).toBe(112);
  });

  /**
   * The correspondence the arithmetic depends on, driven through the scorer
   * rather than restated: `EXCLUSIVE_SIGNAL_TIERS` is a copy of what
   * `nameTier` and `dateOfBirthTier` do, and a third tier added there would
   * silently make this total unreachable — which is a cutoff
   * `unreachableDuplicateThreshold` would then wrongly accept.
   */
  it("is a score two identical residents actually reach", () => {
    const resident = {
      firstName: "Juan",
      middleName: "Santos",
      lastName: "Dela Cruz",
      dateOfBirth: "1990-01-15",
      sex: "MALE" as const,
      barangayId: "00000000-0000-7000-8000-000000000001",
      purokSitio: "Purok 2",
      houseNumber: "12",
      street: "Rizal Street",
      mobileNumber: "09171234567",
    };

    expect(scoreDuplicate(resident, resident, DEFAULT_DUPLICATE_SCORING).score).toBe(
      maximumDuplicateScore(DEFAULT_DUPLICATE_WEIGHTS),
    );
  });

  it("counts only the heavier end of each exclusive tier", () => {
    const naive = DUPLICATE_SIGNALS.reduce(
      (total, signal) => total + DEFAULT_DUPLICATE_WEIGHTS[signal],
      0,
    );

    expect(naive).toBe(160);
    expect(maximumDuplicateScore(DEFAULT_DUPLICATE_WEIGHTS)).toBeLessThan(naive);
  });

  it("accepts a cutoff exactly at the total, which every signal firing reaches", () => {
    expect(
      unreachableDuplicateThreshold({
        ...valid,
        threshold: maximumDuplicateScore(DEFAULT_DUPLICATE_WEIGHTS),
      }),
    ).toBeNull();
  });

  it("refuses one above it, naming the field it belongs to", () => {
    expect(
      unreachableDuplicateThreshold({
        ...valid,
        threshold: maximumDuplicateScore(DEFAULT_DUPLICATE_WEIGHTS) + 1,
      }),
    ).toEqual({ [UNREACHABLE_THRESHOLD_FIELD]: UNREACHABLE_THRESHOLD_MESSAGE });
  });

  /** The rule is over the set being written, not over §42's defaults. */
  it("judges the cutoff against the weights submitted with it", () => {
    const halved = Object.fromEntries(
      DUPLICATE_SIGNALS.map((signal) => [signal, 0]),
    ) as typeof DEFAULT_DUPLICATE_WEIGHTS;

    expect(unreachableDuplicateThreshold({ ...valid, weights: halved })).not.toBeNull();
    expect(
      unreachableDuplicateThreshold({ ...valid, weights: halved, threshold: 0 }),
    ).toBeNull();
  });
});

describe("the settings rows §42's numbers live in", () => {
  it("has one key per tunable number and no more", () => {
    expect(DUPLICATE_SCORING_SETTINGS).toHaveLength(DUPLICATE_SIGNALS.length + 2);
    expect(new Set(DUPLICATE_SCORING_SETTINGS).size).toBe(DUPLICATE_SCORING_SETTINGS.length);
  });

  it("keys every one of them in §58's dotted snake case", () => {
    for (const key of DUPLICATE_SCORING_SETTINGS) {
      expect(key).toMatch(/^duplicate\.[a-z_.]+$/);
    }
  });

  it("seeds exactly the keys it resolves, at the values handed to it", () => {
    const seeds = duplicateScoringSeeds(DEFAULT_DUPLICATE_SCORING);

    expect(seeds.map((seed) => seed.key).sort()).toEqual([...DUPLICATE_SCORING_SETTINGS].sort());

    const values = Object.fromEntries(seeds.map((seed) => [seed.key, seed.value]));

    expect(values[DUPLICATE_THRESHOLD_SETTING]).toBe(DEFAULT_DUPLICATE_SCORING.threshold);
    expect(values[DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING]).toBe(
      DEFAULT_DUPLICATE_SCORING.nameSimilarityFloor,
    );

    for (const signal of DUPLICATE_SIGNALS) {
      expect(values[duplicateWeightSetting(signal)]).toBe(DEFAULT_DUPLICATE_WEIGHTS[signal]);
    }
  });

  it("gives every row §58's human note", () => {
    for (const seed of duplicateScoringSeeds(DEFAULT_DUPLICATE_SCORING)) {
      expect(seed.description.length).toBeGreaterThan(0);
    }
  });
});
