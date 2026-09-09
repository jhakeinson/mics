/**
 * The feature-flags module's public surface (PRD §68).
 *
 * One accessor, and the registration the server runtime performs once. The
 * repository is deliberately *not* re-exported: a feature check goes through
 * the OpenFeature client, never the table (§24, CODING_STANDARDS 5.1), and a
 * barrel that offered both would make querying `feature_flags` directly a
 * matter of picking the shorter import.
 * `tests/unit/feature-flag-boundary.test.ts` pins the files that may reach
 * past this.
 *
 * `resetFeatureFlagProvider` is not here either. It is a test seam, and a
 * public surface that offers "unregister the provider" invites a call site to
 * do it.
 *
 * The registry lives in `@/lib/feature-flags/registry` rather than here, so a
 * client component can name a flag without this barrel pulling the database
 * client into the browser bundle (CODING_STANDARDS 6.6). `./contract.ts` is
 * free of the database for the same reason, and an administration form imports
 * it directly rather than through this file.
 *
 * `./gate.ts` is here for the same reason the accessor is: gating a capability
 * is what a call site actually does with an evaluation, and the two answers it
 * offers — refuse, or omit the surface — are one decision that a route and a
 * page must not reach differently (§33, §63).
 *
 * §36's administration is here beside the accessor, and it is not a second way
 * to read a flag. It changes the configuration and reports what is configured
 * — the rollout an administrator governs — which is a different question from
 * "is this capability available to me here", and one no evaluation abstraction
 * could answer. Its functions all take a `PlatformContext`, so only a caller
 * that has passed §21.4 can reach them.
 */
export {
  FEATURE_FLAG_CREATED,
  FEATURE_FLAG_DISABLED,
  FEATURE_FLAG_ENABLED,
  FEATURE_FLAG_ENTITY_TYPE,
  FEATURE_FLAG_UPDATED,
  readFeatureFlagRollout,
  readFeatureFlagSummaries,
  writeFeatureFlag,
  type FeatureFlagAuditAction,
  type FeatureFlagTarget,
  type FeatureFlagWrite,
} from "./administration";
export {
  featureFlagKeyInput,
  writeFeatureFlagInput,
  type WriteFeatureFlagInput,
} from "./contract";
export type {
  EnvironmentRollout,
  FeatureFlagEnvironmentSummary,
  FeatureFlagRollout,
  FeatureFlagState,
  FeatureFlagSummary,
  MunicipalityRollout,
} from "./rollout";
export {
  evaluateFeatureFlag,
  evaluateFeatureFlags,
  registerFeatureFlagProvider,
  type FeatureFlagEvaluation,
} from "./accessor";
export { availableFeature, requireFeature } from "./gate";
