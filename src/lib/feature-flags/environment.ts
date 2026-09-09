/**
 * The environments a feature flag can be configured for (PRD §28, §30).
 *
 * Declared here rather than inline in `serverEnv()` because two things have to
 * agree on the list: the `FEATURE_FLAG_ENVIRONMENT` variable a deployment
 * declares itself as, and the `feature_flags.environment` column the rows are
 * written to. A row for an environment no deployment can name is unreachable
 * configuration, so the enum has one definition and both read it.
 *
 * §30 fixes the origin of the value: server configuration, never the client.
 * Nothing here parses a request.
 */
export const FEATURE_FLAG_ENVIRONMENTS = [
  "development",
  "test",
  "preview",
  "production",
] as const;

export type FeatureFlagEnvironment = (typeof FEATURE_FLAG_ENVIRONMENTS)[number];
