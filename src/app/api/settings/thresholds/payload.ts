// The narrow file rather than `@/modules/residents`, which re-exports the
// repository and the database client with it (CODING_STANDARDS 6.6): the
// settings editor is a `"use client"` component and imports this type.
import type {
  ClassificationThresholdSource,
  ResolvedClassificationThresholds,
  ResolvedThreshold,
} from "@/modules/residents/thresholds";

/**
 * §40's thresholds on the wire (PRD §40, §58; #76).
 *
 * No `municipalityId`. The pair belongs to the hostname's tenant, there was no
 * parameter that could have named another, and echoing an id back would
 * suggest there had been (§14, CODING_STANDARDS 1.1).
 *
 * Each value carries the layer that decided it, because resolution is per key
 * and an administrator opening this page is deciding between "we chose this"
 * and "this is what we inherit" (§29's shape, applied to settings). A pair
 * that reported one answer for both would have to lie about a municipality
 * that has moved only one of them.
 *
 * There is no timestamp on it. §46's trail answers "when did this change and
 * who changed it", and a `updated_at` beside the number would be a second,
 * weaker account of the same fact — one with no actor on it.
 */
export type ThresholdPayload = {
  value: number;
  source: ClassificationThresholdSource;
};

export type ClassificationThresholdsPayload = {
  minorMaxAge: ThresholdPayload;
  seniorMinAge: ThresholdPayload;
};

/**
 * The resolved pair as the wire states it.
 *
 * A function rather than a spread at the call site, so the two handlers that
 * answer with these rows — the read and the write — cannot serialize them
 * differently.
 */
export function classificationThresholdsPayload(
  resolved: ResolvedClassificationThresholds,
): ClassificationThresholdsPayload {
  return {
    minorMaxAge: thresholdPayload(resolved.minorMaxAge),
    seniorMinAge: thresholdPayload(resolved.seniorMinAge),
  };
}

function thresholdPayload(threshold: ResolvedThreshold): ThresholdPayload {
  return { value: threshold.value, source: threshold.source };
}
