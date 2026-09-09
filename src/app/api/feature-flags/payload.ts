import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";

/**
 * What a caller is told about a flag: the evaluated answer, and nothing about
 * how it was reached (PRD §32).
 *
 * No `municipalityId`, no environment, no row, no layer. §32 says only the
 * necessary evaluated values reach the browser, and each of those would either
 * describe the configuration the platform governs (§36) or hand a client
 * something to try sending back. The answer a caller needs is "is this
 * capability available to me here, and with what parameters".
 */
export type FeatureFlagPayload = {
  key: FeatureFlagKey;
  enabled: boolean;
  /**
   * §28's per-feature JSON, as stored, or `null`. Unparsed: the feature that
   * owns the key validates its own configuration (CODING_STANDARDS 2.4), and a
   * shape claimed here would be a claim about a column nothing has checked.
   */
  config: unknown;
};

export type FeatureFlagsReadPayload = {
  flags: FeatureFlagPayload[];
};

export function featureFlagsPayload(
  evaluations: readonly FeatureFlagEvaluation[],
): FeatureFlagsReadPayload {
  return {
    flags: evaluations.map((evaluation) => ({
      key: evaluation.key,
      enabled: evaluation.enabled,
      config: evaluation.config,
    })),
  };
}
