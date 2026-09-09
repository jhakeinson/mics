import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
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
 * The layer a flag's state came from, once role targeting is out of the
 * question. §27's targeting is the only layer that needs an actor; the three
 * below it are properties of the configuration alone.
 */
export type LayeredFeatureFlag = {
  readonly enabled: boolean;
  readonly config: unknown;
  readonly layer: Exclude<FeatureFlagLayer, "ROLE_TARGETING">;
};

/**
 * §29's first three layers: the registry's default, the global row, then one
 * municipality's override.
 *
 * Extracted because two surfaces need exactly this and must not disagree. An
 * evaluation adds role targeting on top of it and answers for the actor
 * asking; §36's rollout status asks the same question of every municipality at
 * once, for an administrator who is not any of their staff and whose own role
 * must not colour the answer. One function, so "which municipalities have this
 * flag on" can never mean something different from what those municipalities
 * are about to be told.
 *
 * Both rows are optional and either may be absent: a key no row configures
 * resolves to the registry's `false`, which is the layer §35 fails safe to
 * (CODING_STANDARDS 5.2).
 */
export function layerFeatureFlag(
  key: FeatureFlagKey,
  global: FeatureFlagRecord | undefined,
  override: FeatureFlagRecord | undefined,
): LayeredFeatureFlag {
  // Widened deliberately: the registry types every default `false`
  // (CODING_STANDARDS 5.2), and a row is what may make it true.
  let enabled: boolean = FEATURE_FLAGS[key].defaultEnabled;
  let config: unknown = null;
  let layer: LayeredFeatureFlag["layer"] = "REGISTRY_DEFAULT";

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

  return { enabled, config, layer };
}

/**
 * The two rows §29 layers for one key and one municipality, out of whatever
 * rows a caller has to hand.
 *
 * Both callers — an evaluation and §36's delegated configuration read — have
 * the same rows and want the same pair, and doing it twice is how the two come
 * to disagree about which row is an override. The municipality is compared by
 * id rather than taken as "the row that has one": a source that ever returned
 * two tenants' rows would otherwise resolve to whichever came first.
 */
export function selectFeatureFlagLayers(
  key: FeatureFlagKey,
  rows: readonly FeatureFlagRecord[],
  municipalityId: string,
): { global: FeatureFlagRecord | undefined; override: FeatureFlagRecord | undefined } {
  const applicable = rows.filter((row) => row.key === key);

  return {
    global: applicable.find((row) => row.municipalityId === null),
    override: applicable.find((row) => row.municipalityId === municipalityId),
  };
}

/**
 * Resolves one key against the rows that apply to a tenant.
 *
 * The rows are whatever `listApplicableFeatureFlags` returned — the tenant's
 * own overrides plus the platform-wide defaults it inherits, and nothing else,
 * because the predicate that fetched them said so (CODING_STANDARDS 1.2). This
 * function re-selects by key rather than assuming the caller filtered, so one
 * read of a tenant's whole configuration can answer every key.
 *
 * Role targeting only ever subtracts, for the reasons ADR-0009 records; the
 * last layer here is the one that can turn a `true` into a `false` and never
 * the reverse.
 *
 * The tenant and the role both come from the resolved context rather than from
 * anything the evaluation carried, which is what the provider has already
 * proved. Taking the tenant here as well as in the query is not belt and
 * braces: it is what makes the override selection say which municipality it
 * means, and `selectFeatureFlagLayers` above is where that comparison lives.
 */
export function resolveFeatureFlag(
  key: FeatureFlagKey,
  rows: readonly FeatureFlagRecord[],
  context: TenantRequestContext,
): ResolvedFeatureFlag {
  const { global, override } = selectFeatureFlagLayers(key, rows, context.municipalityId);
  const { enabled, config, layer } = layerFeatureFlag(key, global, override);

  const roles = enabled ? parseRoleTargeting(config) : null;

  if (roles !== null && !roleIsTargeted(roles, context.actorRole)) {
    return { enabled: false, config, layer: "ROLE_TARGETING" };
  }

  return { enabled, config, layer };
}
