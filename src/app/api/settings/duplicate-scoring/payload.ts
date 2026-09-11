// The narrow file rather than `@/modules/duplicates`, which re-exports the
// repository and the database client with it (CODING_STANDARDS 6.6): an editor
// for these numbers is `"use client"` code and imports this type.
import type {
  DuplicateScoringSource,
  ResolvedDuplicateScoring,
  ResolvedDuplicateValue,
} from "@/modules/duplicates/scoring-settings";
import { DUPLICATE_SIGNALS, type DuplicateSignal } from "@/modules/duplicates/contract";

/**
 * §42's tuning on the wire (PRD §42, §58; #98).
 *
 * No `municipalityId`. The configuration belongs to the hostname's tenant,
 * there was no parameter that could have named another, and echoing an id back
 * would suggest there had been (§14, CODING_STANDARDS 1.1).
 *
 * Each value carries the layer that decided it, because resolution is per key
 * and somebody opening this is deciding between "we chose this" and "this is
 * what we inherit" (§29's shape, applied to settings). A single source over
 * the set would have to lie about a municipality that has moved one weight.
 *
 * There is no timestamp on it. §46's trail answers "when did this change and
 * who changed it", and an `updated_at` beside the number would be a second,
 * weaker account of the same fact — one with no actor on it.
 */
export type DuplicateScoringValuePayload = {
  value: number;
  source: DuplicateScoringSource;
};

export type DuplicateScoringPayload = {
  weights: Record<DuplicateSignal, DuplicateScoringValuePayload>;
  threshold: DuplicateScoringValuePayload;
  nameSimilarityFloor: DuplicateScoringValuePayload;
};

/**
 * The resolved configuration as the wire states it.
 *
 * A function rather than a spread at the call site, so the two handlers that
 * answer with these rows — the read and the write — cannot serialize them
 * differently.
 */
export function duplicateScoringPayload(
  resolved: ResolvedDuplicateScoring,
): DuplicateScoringPayload {
  return {
    weights: Object.fromEntries(
      DUPLICATE_SIGNALS.map((signal) => [signal, valuePayload(resolved.weights[signal])]),
    ) as Record<DuplicateSignal, DuplicateScoringValuePayload>,
    threshold: valuePayload(resolved.threshold),
    nameSimilarityFloor: valuePayload(resolved.nameSimilarityFloor),
  };
}

function valuePayload(resolved: ResolvedDuplicateValue): DuplicateScoringValuePayload {
  return { value: resolved.value, source: resolved.source };
}
