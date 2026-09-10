import { describe, expect, it } from "vitest";

import { MAX_RESIDENT_AGE_YEARS } from "@/modules/residents/contract";
import {
  classificationThresholdValue,
  classifyAge,
  OVERLAPPING_THRESHOLDS_FIELD,
  OVERLAPPING_THRESHOLDS_MESSAGE,
  updateClassificationThresholdsInput,
} from "@/modules/residents/classification";

/**
 * #76's write contract (PRD §40, §21.3; ADR-0021): what a municipal
 * administrator may set §40's thresholds to.
 *
 * Pure, so it needs no database and no request (CODING_STANDARDS 8.1). The
 * route parses this same schema on arrival and the editor parses it before
 * submitting, so every refusal below is one an administrator sees against an
 * input and one the server makes independently (CODING_STANDARDS 1.6, §63).
 */

const VALID = { minorMaxAge: 17, seniorMinAge: 60 };

const messages = (input: unknown): Record<string, string> => {
  const parsed = updateClassificationThresholdsInput.safeParse(input);

  if (parsed.success) {
    throw new Error("expected the contract to refuse this input");
  }

  return Object.fromEntries(
    parsed.error.issues.map((issue) => [issue.path.join(".") || "(root)", issue.message]),
  );
};

describe("the pair a municipality may write", () => {
  it("accepts §40's own defaults", () => {
    expect(updateClassificationThresholdsInput.parse(VALID)).toEqual(VALID);
  });

  it("accepts a municipality that has moved both numbers", () => {
    expect(
      updateClassificationThresholdsInput.parse({ minorMaxAge: 20, seniorMinAge: 65 }),
    ).toEqual({ minorMaxAge: 20, seniorMinAge: 65 });
  });

  it("requires both numbers, because the rule is about the pair (ADR-0021)", () => {
    // A patch naming one of them would be judged against whatever the other
    // happens to be in the database, on a stored pair that is not guaranteed
    // coherent — so the contract has no partial form at all.
    expect(messages({ minorMaxAge: 17 })).toHaveProperty("seniorMinAge");
    expect(messages({ seniorMinAge: 60 })).toHaveProperty("minorMaxAge");
  });

  it("names no municipality, in any spelling", () => {
    // Zod strips what the schema does not name, so a caller that sends one has
    // sent nothing (§14, CODING_STANDARDS 1.1).
    const parsed = updateClassificationThresholdsInput.parse({
      ...VALID,
      municipalityId: "d1f6d0a4-5f1a-4a2e-9f3a-2f5c9f0f6a11",
    });

    expect(parsed).toEqual(VALID);
    expect(Object.keys(parsed)).toEqual(["minorMaxAge", "seniorMinAge"]);
  });
});

describe("an overlapping pair", () => {
  it("is refused against the field the editor shows it on", () => {
    expect(messages({ minorMaxAge: 60, seniorMinAge: 60 })).toEqual({
      [OVERLAPPING_THRESHOLDS_FIELD]: OVERLAPPING_THRESHOLDS_MESSAGE,
    });
  });

  it("is refused at the boundary, not only well past it", () => {
    // Equal is already overlapping: `classifyAge` asks minor first, so an age
    // of exactly 60 under this pair would read MINOR and no resident could
    // ever be a senior citizen.
    expect(classifyAge(60, { minorMaxAge: 60, seniorMinAge: 60 })).toBe("MINOR");
    expect(messages({ minorMaxAge: 60, seniorMinAge: 60 })).toHaveProperty(
      OVERLAPPING_THRESHOLDS_FIELD,
    );

    // One below is the tightest coherent pair, and it is accepted: it leaves
    // no adults, which is a policy rather than a contradiction.
    expect(
      updateClassificationThresholdsInput.parse({ minorMaxAge: 59, seniorMinAge: 60 }),
    ).toEqual({ minorMaxAge: 59, seniorMinAge: 60 });
  });

  it("blames one input rather than the form, so there is somewhere to show it", () => {
    const issues = updateClassificationThresholdsInput.safeParse({
      minorMaxAge: 70,
      seniorMinAge: 60,
    });

    expect(issues.success).toBe(false);
    expect(issues.error?.issues.map((issue) => issue.path)).toEqual([
      [OVERLAPPING_THRESHOLDS_FIELD],
    ]);
  });
});

describe("each number on its own", () => {
  /**
   * The per-value bound is `classificationThresholdValue`, which is also what
   * the *read* path parses a stored row through. Asserting they are the same
   * schema is what rules out the drift that matters: a value the write accepts
   * and the read discards is a municipality whose configured policy silently
   * does nothing.
   */
  it("is the same schema the read path applies to a stored row", () => {
    for (const rejected of [-1, 17.5, "17", null, MAX_RESIDENT_AGE_YEARS + 1]) {
      expect(classificationThresholdValue.safeParse(rejected).success).toBe(false);
      expect(
        updateClassificationThresholdsInput.safeParse({ ...VALID, minorMaxAge: rejected })
          .success,
      ).toBe(false);
    }
  });

  it("refuses a fraction, a negative and a string, against its own field", () => {
    expect(messages({ ...VALID, minorMaxAge: 17.5 })).toHaveProperty("minorMaxAge");
    expect(messages({ ...VALID, seniorMinAge: -1 })).toHaveProperty("seniorMinAge");
    expect(messages({ ...VALID, seniorMinAge: "60" })).toHaveProperty("seniorMinAge");
  });

  it("refuses an age above the oldest recordable resident", () => {
    // A threshold above it would classify an entire municipality into one
    // group, which is a typo and not a policy.
    expect(messages({ minorMaxAge: 17, seniorMinAge: MAX_RESIDENT_AGE_YEARS + 1 })).toHaveProperty(
      "seniorMinAge",
    );
    expect(
      updateClassificationThresholdsInput.safeParse({
        minorMaxAge: 17,
        seniorMinAge: MAX_RESIDENT_AGE_YEARS,
      }).success,
    ).toBe(true);
  });

  it("accepts zero, which is a municipality with no minors", () => {
    // Nobody's age is below zero, so the group is empty rather than
    // impossible — and refusing it would be this schema inventing a policy.
    expect(
      updateClassificationThresholdsInput.safeParse({ minorMaxAge: 0, seniorMinAge: 60 }).success,
    ).toBe(true);
  });
});
