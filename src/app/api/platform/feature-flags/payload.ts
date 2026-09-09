import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import type {
  EnvironmentRollout,
  FeatureFlagAuditAction,
  FeatureFlagEnvironmentSummary,
  FeatureFlagRollout,
  FeatureFlagState,
  FeatureFlagSummary,
  MunicipalityRollout,
} from "@/modules/feature-flags";

/**
 * What §36's administration surface puts on the wire.
 *
 * This is the one flag payload that says how an answer was reached.
 * `src/app/api/feature-flags/payload.ts` deliberately does the opposite — §32
 * admits only the evaluated values to a tenant's browser, and never the layer,
 * the environment or the targeting — and the difference is the audience, not
 * an inconsistency: the caller here is the super administrator who owns the
 * rollout, on the platform's own hostname, having passed §21.4.
 *
 * The timestamps are serialized here rather than left to `Response.json` to
 * turn a `Date` into a string behind the type's back — the payload type is
 * what a caller parses, so it says string.
 */

export type FeatureFlagStatePayload = Omit<FeatureFlagState, "updatedAt" | "roles"> & {
  roles: string[] | null;
  updatedAt: string | null;
};

function statePayload(state: FeatureFlagState): FeatureFlagStatePayload {
  return {
    enabled: state.enabled,
    config: state.config,
    roles: state.roles === null ? null : [...state.roles],
    layer: state.layer,
    updatedAt: state.updatedAt?.toISOString() ?? null,
  };
}

export type MunicipalityRolloutPayload = Omit<MunicipalityRollout, "state"> & {
  state: FeatureFlagStatePayload;
};

export type EnvironmentRolloutPayload = {
  environment: EnvironmentRollout["environment"];
  default: FeatureFlagStatePayload;
  municipalities: MunicipalityRolloutPayload[];
  enabledMunicipalityIds: string[];
};

export type FeatureFlagRolloutPayload = {
  key: FeatureFlagRollout["key"];
  delegable: boolean;
  environments: EnvironmentRolloutPayload[];
};

export function featureFlagRolloutPayload(
  rollout: FeatureFlagRollout,
): FeatureFlagRolloutPayload {
  return {
    key: rollout.key,
    delegable: rollout.delegable,
    environments: rollout.environments.map((environment) => ({
      environment: environment.environment,
      default: statePayload(environment.default),
      municipalities: environment.municipalities.map((entry) => ({
        id: entry.id,
        name: entry.name,
        status: entry.status,
        overridden: entry.overridden,
        state: statePayload(entry.state),
      })),
      enabledMunicipalityIds: [...environment.enabledMunicipalityIds],
    })),
  };
}

export type FeatureFlagSummaryPayload = {
  key: FeatureFlagSummary["key"];
  delegable: boolean;
  municipalities: number;
  environments: (Omit<FeatureFlagEnvironmentSummary, "default"> & {
    default: FeatureFlagStatePayload;
  })[];
};

export function featureFlagSummaryPayload(
  summary: FeatureFlagSummary,
): FeatureFlagSummaryPayload {
  return {
    key: summary.key,
    delegable: summary.delegable,
    municipalities: summary.municipalities,
    environments: summary.environments.map((environment) => ({
      environment: environment.environment,
      default: statePayload(environment.default),
      overrides: environment.overrides,
      enabled: environment.enabled,
    })),
  };
}

/** What one write answers with: the row as it now stands, and what was recorded. */
export type FeatureFlagWritePayload = {
  key: string;
  municipalityId: string | null;
  environment: FeatureFlagEnvironment;
  enabled: boolean;
  config: unknown;
  /** §37's event this write appended, so the caller can quote it. */
  action: FeatureFlagAuditAction;
  updatedAt: string;
};
