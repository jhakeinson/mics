import { FEATURE_FLAGS, type FeatureFlagKey } from "@/lib/feature-flags/registry";
import { parseRoleTargeting, roleIsTargeted } from "@/lib/feature-flags/targeting";

import type { FeatureFlagRecord } from "./repository";

/**
 * §29's resolution order, as one pure function.
 *
 * ```text
 * Registry default
 *       ↓
 * Global default
 *       ↓
 * Municipality override
 *       ↓
 * Role targeting
 * ```
 *
 * Pure on purpose (CODING_STANDARDS 8.1): the order is the rule the whole
 * ticket is about, and it is testable against a handful of rows without a
 * database, a request or the OpenFeature SDK. The provider is the only caller
 * and does nothing but fetch the rows and hand them here.
 *
 * §29 names three layers; there are four, because the registry's default is
 * the layer §35 fails safe to. A key that no row configures — a fresh
 * deployment, a flag whose global row was never seeded, a key retired from the
 * table — has to resolve to something, and the only answer that cannot
 * activate a capability by accident is the registry's `false`
 * (CODING_STANDARDS 5.2).
 */

/** Which layer decided the answer. Reported so §36's rollout view can say. */
export type FeatureFlagLayer =
  | "REGISTRY_DEFAULT"
  | "GLOBAL"
  | "MUNICIPALITY"
  | "ROLE_TARGETING";

export type ResolvedFeatureFlag = {
  readonly enabled: boolean;
  /**
   * §28's per-feature JSON, as stored. `unknown` because the feature that owns
   * the key is the only thing that knows what a valid configuration looks
   * like, and it parses it at its own boundary (CODING_STANDARDS 2.4).
   */
  readonly config: unknown;
  readonly layer: FeatureFlagLayer;
};

/**
 * Resolves one key against the rows that apply to a tenant.
 *
 * The rows are whatever `listApplicableFeatureFlags` returned — the tenant's
 * own overrides plus the platform-wide defaults it inherits, and nothing else,
 * because the predicate that fetched them said so (CODING_STANDARDS 1.2). This
 * function re-selects by key rather than assuming the caller filtered, so one
 * read of a tenant's whole configuration can answer every key.
 *
 * Role targeting only ever subtracts. A flag the layers above resolved to off
 * is off whoever asks, and a role that is not targeted turns a municipality's
 * `true` into `false` — never the reverse. §27's example is exactly that
 * narrowing: `household_registry` on for a municipality, but on for its
 * administrators before its barangay staff. A targeting list that could switch
 * a flag *on* would make the layer above it unreadable, and would mean a
 * capability could be activated by configuration nobody looking at the
 * municipality's row would see.
 */
export function resolveFeatureFlag(
  key: FeatureFlagKey,
  rows: readonly FeatureFlagRecord[],
  role: string | null,
): ResolvedFeatureFlag {
  const applicable = rows.filter((row) => row.key === key);
  const global = applicable.find((row) => row.municipalityId === null);
  const override = applicable.find((row) => row.municipalityId !== null);

  // Widened deliberately: the registry types every default `false`
  // (CODING_STANDARDS 5.2), and a row is what may make it true.
  let enabled: boolean = FEATURE_FLAGS[key].defaultEnabled;
  let config: unknown = null;
  let layer: FeatureFlagLayer = "REGISTRY_DEFAULT";

  if (global !== undefined) {
    enabled = global.enabled;
    config = global.config;
    layer = "GLOBAL";
  }

  if (override !== undefined) {
    enabled = override.enabled;
    // An override with no `config` of its own inherits the global one rather
    // than clearing it: §29's override is an opinion about *this tenant's*
    // state, and a tenant that was switched on without being reconfigured is
    // running the platform's configuration for the feature. Clearing a
    // capability's parameters is said explicitly, by writing a config.
    config = override.config ?? config;
    layer = "MUNICIPALITY";
  }

  const roles = enabled ? parseRoleTargeting(config) : null;

  if (roles !== null && !roleIsTargeted(roles, role)) {
    return { enabled: false, config, layer: "ROLE_TARGETING" };
  }

  return { enabled, config, layer };
}
