/**
 * The feature-flags module's public surface (PRD §68).
 *
 * Only the storage reads exist so far, and they are not for application code:
 * a feature check goes through the OpenFeature client, never this module's
 * repository (CODING_STANDARDS 5.1). The provider that turns these rows into
 * an evaluation is the next ticket's.
 *
 * The registry lives in `@/lib/feature-flags/registry` rather than here, so a
 * client component can name a flag without this barrel pulling the database
 * client into the browser bundle (CODING_STANDARDS 6.6).
 */
export {
  findApplicableFeatureFlag,
  listApplicableFeatureFlags,
  type FeatureFlagRecord,
} from "./repository";
