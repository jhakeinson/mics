import type { FeatureFlagEnvironment } from "./environment";
import type { FeatureFlagKey } from "./registry";

/**
 * A flag key as a person reads it (PRD §36, §88).
 *
 * Derived from the key rather than kept as a table beside the registry. A
 * label table would be a second list to edit when §88 grows a key, and the one
 * that got forgotten would leave an administration screen showing
 * `household_registry` beside five prose labels — or, worse, a stale label for
 * a capability that had been renamed. The keys are already the PRD's own
 * vocabulary (CODING_STANDARDS 9.3), so un-snaking one loses nothing.
 *
 * Pure data with no database and no OpenFeature import, for the reason
 * `./registry` is: both administration screens are client components, and they
 * must be able to render a flag's name without the module barrel pulling `pg`
 * into the browser bundle (CODING_STANDARDS 6.6).
 *
 * Typed to `FeatureFlagKey` and not `string`: a screen labelling something
 * that is not a declared flag is a bug worth a compile error, not a
 * best-effort prettification.
 */
export function featureFlagLabel(key: FeatureFlagKey): string {
  const words = key.split("_");

  return words
    .map((word, index) =>
      index === 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word,
    )
    .join(" ");
}

/**
 * How an environment is written on screen. §30's values are lower-case
 * identifiers; only their first letter changes here, so the word an
 * administrator reads is still the one they would set
 * `FEATURE_FLAG_ENVIRONMENT` to.
 */
export function featureFlagEnvironmentLabel(environment: FeatureFlagEnvironment): string {
  return `${environment.charAt(0).toUpperCase()}${environment.slice(1)}`;
}
