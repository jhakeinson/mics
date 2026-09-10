import { describe, expect, it } from "vitest";

import type { ClassificationThresholdsPayload } from "@/app/api/settings/thresholds/payload";
import {
  OVERLAPPING_THRESHOLDS_FIELD,
  OVERLAPPING_THRESHOLDS_MESSAGE,
} from "@/modules/residents/classification";
import {
  THRESHOLD_FIELDS,
  thresholdFormValues,
  thresholdSubmission,
} from "@/app/settings/thresholds/form";

/**
 * #76's editor, at the seam where its two decisions live: what the inputs
 * start at, and what the rows become when they are submitted (PRD §40; story
 * 8).
 *
 * Pure, so neither needs a browser (CODING_STANDARDS 8.1). Nothing here
 * restates a rule — every refusal is the shared contract's, which the route
 * parses again on arrival, so the message beside an input is the one the
 * server would have answered with (CODING_STANDARDS 1.6, 2.4).
 */

const payload = (
  minorMaxAge: number,
  seniorMinAge: number,
  source: ClassificationThresholdsPayload["minorMaxAge"]["source"] = "PLATFORM",
): ClassificationThresholdsPayload => ({
  minorMaxAge: { value: minorMaxAge, source },
  seniorMinAge: { value: seniorMinAge, source },
});

describe("what the inputs start at", () => {
  it("shows the resolved pair, whichever layer decided each", () => {
    expect(thresholdFormValues(payload(17, 60))).toEqual({
      minorMaxAge: "17",
      seniorMinAge: "60",
    });
  });

  it("shows an inherited value the same way it shows a chosen one", () => {
    // The provenance is copy beside the input, not a different value: an
    // administrator saving an inherited pair unchanged is adopting it, and the
    // form must submit the numbers they can see.
    const inherited = thresholdFormValues(payload(17, 60, "ENVIRONMENT"));

    expect(inherited).toEqual(thresholdFormValues(payload(17, 60, "MUNICIPALITY")));
  });

  it("has an input for each of §40's two numbers and no other", () => {
    expect([...THRESHOLD_FIELDS]).toEqual(["minorMaxAge", "seniorMinAge"]);
  });
});

describe("what the form sends", () => {
  it("sends both numbers, parsed out of the strings the inputs hold", () => {
    expect(thresholdSubmission({ minorMaxAge: "20", seniorMinAge: "65" })).toEqual({
      ok: true,
      input: { minorMaxAge: 20, seniorMinAge: 65 },
    });
  });

  it("reports an overlapping pair against one input rather than as a banner", () => {
    expect(thresholdSubmission({ minorMaxAge: "65", seniorMinAge: "60" })).toEqual({
      ok: false,
      errors: { [OVERLAPPING_THRESHOLDS_FIELD]: OVERLAPPING_THRESHOLDS_MESSAGE },
    });
  });

  it("refuses an emptied input rather than reading it as zero", () => {
    // `Number("")` is 0, and 0 is a threshold the contract accepts — so the
    // coercion would turn "I cleared this" into "every resident is an adult".
    const refused = thresholdSubmission({ minorMaxAge: "", seniorMinAge: "60" });

    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.errors.minorMaxAge).toBeDefined();
  });

  it("refuses a word and a fraction against the input that holds it", () => {
    for (const typed of ["seventeen", "17.5"]) {
      const refused = thresholdSubmission({ minorMaxAge: typed, seniorMinAge: "60" });

      expect(refused.ok, typed).toBe(false);
      expect(refused.ok === false && refused.errors.minorMaxAge, typed).toBeDefined();
    }
  });

  it("accepts whitespace around a number, which is what a paste leaves", () => {
    expect(thresholdSubmission({ minorMaxAge: " 17 ", seniorMinAge: "60" })).toEqual({
      ok: true,
      input: { minorMaxAge: 17, seniorMinAge: 60 },
    });
  });
});
