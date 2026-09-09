import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";

/**
 * What a caller is told about a flag: the evaluated answer, and nothing about
 * how it was reached (PRD §32).
 *
 * No `municipalityId`, no environment, no row, no layer, and no targeting.
 * §32 says only the necessary evaluated values reach the browser, and each of
 * those would either describe the configuration the platform governs (§36) or
 * hand a client something to try sending back. The answer a caller needs is
 * "is this capability available to me here, and with what parameters".
 */
export type FeatureFlagPayload = {
  key: FeatureFlagKey;
  enabled: boolean;
  /**
   * §28's per-feature JSON, minus §27's targeting, or `null`. Unparsed
   * otherwise: the feature that owns the key validates its own configuration
   * (CODING_STANDARDS 2.4), and a shape claimed here would be a claim about a
   * column nothing has checked.
   */
  config: unknown;
};

export type FeatureFlagsReadPayload = {
  flags: FeatureFlagPayload[];
};

/**
 * The configuration a caller may see, which is not the row's.
 *
 * Two things are removed. A capability that is off has no parameters worth
 * publishing — the caller is not going to use them, and for a flag §27's
 * targeting turned off they would be the configuration of a rollout this actor
 * is not in. And the targeting list itself never travels: it is the platform's
 * rollout plan (§36), it says which *other* roles are in it, and §32 admits
 * only the evaluated values to the browser.
 */
function publishableConfig(evaluation: FeatureFlagEvaluation): unknown {
  if (!evaluation.enabled || typeof evaluation.config !== "object" || evaluation.config === null) {
    return null;
  }

  const published = Object.fromEntries(
    Object.entries(evaluation.config).filter(([key]) => key !== ROLE_TARGETING_KEY),
  );

  // An object that held nothing but the targeting is no configuration at all,
  // and `{}` would claim a decision nobody made (§28).
  return Object.keys(published).length === 0 ? null : published;
}

export function featureFlagsPayload(
  evaluations: readonly FeatureFlagEvaluation[],
): FeatureFlagsReadPayload {
  return {
    flags: evaluations.map((evaluation) => ({
      key: evaluation.key,
      enabled: evaluation.enabled,
      config: publishableConfig(evaluation),
    })),
  };
}
