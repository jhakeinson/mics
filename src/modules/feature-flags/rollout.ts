import {
  FEATURE_FLAGS,
  FEATURE_FLAG_KEYS,
  type FeatureFlagKey,
} from "@/lib/feature-flags/registry";
import {
  FEATURE_FLAG_ENVIRONMENTS,
  type FeatureFlagEnvironment,
} from "@/lib/feature-flags/environment";
import { parseRoleTargeting } from "@/lib/feature-flags/targeting";
import type { MunicipalityRecord } from "@/modules/municipalities";

import type { FeatureFlagRow } from "./repository";
import { layerFeatureFlag, type LayeredFeatureFlag } from "./resolution";

/**
 * §36's rollout status: which municipalities have this flag on, and how each
 * of them came to.
 *
 * Pure (CODING_STANDARDS 8.1) — it takes rows and a list of municipalities and
 * returns the answer, so the shape an administrator reads is testable without
 * a database. The reads that fetch its arguments are in `./administration.ts`.
 *
 * It is built on `layerFeatureFlag`, the same function an evaluation resolves
 * through, so the status cannot claim a municipality is on while that
 * municipality's own staff are told it is off. §27's role targeting is
 * *reported* rather than applied: the rollout view answers for a whole
 * municipality, and there is no actor whose role it could apply the last layer
 * for. An administrator reading "on, targeted at org:municipal_admin" knows
 * both halves; an administrator shown a bare `false` computed against their
 * own absent role would know neither.
 */

/**
 * The municipality columns a rollout view names. Only these, so the reads stay
 * cheap, and picked from the register's own record rather than restated so the
 * two cannot disagree about what a status is.
 *
 * `status` is carried because a withdrawn tenant still has rows (§47 archives
 * rather than deletes), and "which municipalities have this flag on" reads
 * very differently if one of them is no longer being served.
 */
export type RolloutMunicipality = Pick<MunicipalityRecord, "id" | "name" | "status">;

/** What one flag is, at one layer, in one environment. */
export type FeatureFlagState = {
  readonly enabled: boolean;
  /** §28's per-feature JSON as stored, targeting included. Unparsed (2.4). */
  readonly config: unknown;
  /**
   * §27's targeting, read out of `config` so the administrator does not have
   * to know ADR-0009's storage decision to see it. `null` is "no targeting
   * configured", which is also how a malformed value reads.
   */
  readonly roles: readonly string[] | null;
  /** Which of §29's layers decided it — every one but the actor-dependent last. */
  readonly layer: LayeredFeatureFlag["layer"];
  /** When the deciding row last changed, or null when no row decided it. */
  readonly updatedAt: Date | null;
};

/** One municipality's answer for one flag in one environment. */
export type MunicipalityRollout = RolloutMunicipality & {
  readonly state: FeatureFlagState;
  /** Whether this municipality has a row of its own, rather than inheriting (§29). */
  readonly overridden: boolean;
};

export type EnvironmentRollout = {
  readonly environment: FeatureFlagEnvironment;
  /** The platform-wide default every municipality below inherits (§29). */
  readonly default: FeatureFlagState;
  readonly municipalities: readonly MunicipalityRollout[];
  /**
   * §36's question, answered rather than left to be derived: the
   * municipalities this flag is on for, in this environment. Present as well
   * as the list above because that is what an administrator came to read, and
   * a caller recomputing it from `municipalities` would be reimplementing §29
   * in a browser.
   */
  readonly enabledMunicipalityIds: readonly string[];
};

export type FeatureFlagRollout = {
  readonly key: FeatureFlagKey;
  /** Whether a municipal administrator may write it for their own tenant (§36). */
  readonly delegable: boolean;
  readonly environments: readonly EnvironmentRollout[];
};

/** The per-environment summary the index of §88's registry shows. */
export type FeatureFlagEnvironmentSummary = {
  readonly environment: FeatureFlagEnvironment;
  readonly default: FeatureFlagState;
  /** Municipalities carrying a row of their own for this key and environment. */
  readonly overrides: number;
  /** Municipalities the flag is on for, out of `municipalities` below. */
  readonly enabled: number;
};

export type FeatureFlagSummary = {
  readonly key: FeatureFlagKey;
  readonly delegable: boolean;
  /** How many municipalities the counts above are out of. */
  readonly municipalities: number;
  readonly environments: readonly FeatureFlagEnvironmentSummary[];
};

function stateOf(
  key: FeatureFlagKey,
  global: FeatureFlagRow | undefined,
  override: FeatureFlagRow | undefined,
): FeatureFlagState {
  const layered = layerFeatureFlag(key, global, override);
  const deciding = layered.layer === "MUNICIPALITY" ? override : global;

  return {
    enabled: layered.enabled,
    config: layered.config,
    roles: parseRoleTargeting(layered.config),
    layer: layered.layer,
    updatedAt: deciding?.updatedAt ?? null,
  };
}

/**
 * The rollout of one key across every municipality and every environment.
 *
 * Every municipality appears, not only the ones with a row: "which
 * municipalities have this flag on" includes the ones that are on because the
 * global default is, and an administrator staging a rollout needs to see the
 * tenants that have not been touched yet. The row set that costs is bounded by
 * §82's low hundreds of municipalities times §30's four environments.
 */
export function featureFlagRollout(
  key: FeatureFlagKey,
  rows: readonly FeatureFlagRow[],
  municipalities: readonly RolloutMunicipality[],
): FeatureFlagRollout {
  const forKey = rows.filter((row) => row.key === key);

  return {
    key,
    delegable: FEATURE_FLAGS[key].delegable,
    environments: FEATURE_FLAG_ENVIRONMENTS.map((environment) => {
      const inEnvironment = forKey.filter((row) => row.environment === environment);
      const global = inEnvironment.find((row) => row.municipalityId === null);

      const entries = municipalities.map((municipality): MunicipalityRollout => {
        const override = inEnvironment.find((row) => row.municipalityId === municipality.id);

        return {
          ...municipality,
          state: stateOf(key, global, override),
          overridden: override !== undefined,
        };
      });

      return {
        environment,
        default: stateOf(key, global, undefined),
        municipalities: entries,
        enabledMunicipalityIds: entries
          .filter((entry) => entry.state.enabled)
          .map((entry) => entry.id),
      };
    }),
  };
}

/**
 * Every declared key at a glance (§88), with the counts that say whether a
 * rollout has started.
 *
 * The counts and not the municipalities: the index shows five keys times four
 * environments, and nesting every tenant under each would be the same data as
 * the rollout view above, five times over, for a screen nobody reads that way.
 * The rollout view is one request away.
 *
 * Counted from the rows rather than by building each municipality's answer and
 * filtering it, which is the same arithmetic without the array: an override is
 * a row naming a municipality, and a municipality is on when its own row says
 * so or, having none, when the global default does.
 */
export function featureFlagSummaries(
  rows: readonly FeatureFlagRow[],
  municipalities: readonly RolloutMunicipality[],
): FeatureFlagSummary[] {
  return FEATURE_FLAG_KEYS.map((key) => {
    const forKey = rows.filter((row) => row.key === key);

    return {
      key,
      delegable: FEATURE_FLAGS[key].delegable,
      municipalities: municipalities.length,
      environments: FEATURE_FLAG_ENVIRONMENTS.map((environment) => {
        const inEnvironment = forKey.filter((row) => row.environment === environment);
        const global = inEnvironment.find((row) => row.municipalityId === null);
        const overrides = new Map(
          inEnvironment
            .filter((row) => row.municipalityId !== null)
            .map((row) => [row.municipalityId, row]),
        );

        const enabled = municipalities.filter(
          (municipality) =>
            layerFeatureFlag(key, global, overrides.get(municipality.id)).enabled,
        ).length;

        return {
          environment,
          default: stateOf(key, global, undefined),
          // Only the rows naming a municipality the register still holds: a
          // row for a tenant that is gone is not an override of anything.
          overrides: municipalities.filter((municipality) => overrides.has(municipality.id))
            .length,
          enabled,
        };
      }),
    };
  });
}
