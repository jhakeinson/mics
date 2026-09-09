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
 * client into the browser bundle (CODING_STANDARDS 6.6).
 */
export {
  evaluateFeatureFlag,
  evaluateFeatureFlags,
  registerFeatureFlagProvider,
  type FeatureFlagEvaluation,
} from "./accessor";
