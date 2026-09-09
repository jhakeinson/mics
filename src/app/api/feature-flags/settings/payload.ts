import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import type { DelegatedFeatureFlag, FeatureFlagAuditAction } from "@/modules/feature-flags";

/**
 * What §36's delegated surface puts on the wire (#52).
 *
 * Between the platform's payload and the tenant-facing one, and deliberately
 * so. `src/app/api/platform/feature-flags/payload.ts` publishes every layer,
 * every environment and every municipality, because its caller owns the
 * rollout; `src/app/api/feature-flags/payload.ts` publishes only evaluated
 * values, because §32 admits nothing else to a browser. The caller here owns
 * one municipality's configuration and nothing else, so the payload names that
 * municipality's answer and whether the municipality chose it — and no
 * environment, no municipality id, no role targeting and no other tenant.
 *
 * Only delegable keys ever appear, because the module lists them; there is no
 * filter here to forget. A platform-controlled flag is absent from this
 * response for every role.
 *
 * The timestamp is serialized here rather than left to `Response.json` to turn
 * a `Date` into a string behind the type's back — the payload type is what a
 * caller parses, so it says string.
 */

export type DelegatedFeatureFlagPayload = {
  key: FeatureFlagKey;
  enabled: boolean;
  /** Whether the municipality has a row of its own, or inherits the default (§29). */
  overridden: boolean;
  updatedAt: string | null;
};

export type DelegatedFeatureFlagsReadPayload = {
  flags: DelegatedFeatureFlagPayload[];
};

export function delegatedFeatureFlagPayload(
  flag: DelegatedFeatureFlag,
): DelegatedFeatureFlagPayload {
  return {
    key: flag.key,
    enabled: flag.enabled,
    overridden: flag.overridden,
    updatedAt: flag.updatedAt?.toISOString() ?? null,
  };
}

/**
 * What one delegated write answers with.
 *
 * No `municipalityId`: the row written is the hostname's tenant's, there was
 * no parameter that could have named another, and echoing an id back would
 * suggest there had been (CODING_STANDARDS 1.1). No `environment` either —
 * §30's value is the deployment's, not the caller's to choose.
 *
 * `action` is the §37 event the write appended, so the administrator can quote
 * it when they go looking for the row in their own audit trail (§46).
 */
export type DelegatedFeatureFlagWritePayload = {
  key: FeatureFlagKey;
  enabled: boolean;
  action: FeatureFlagAuditAction;
  updatedAt: string;
};
