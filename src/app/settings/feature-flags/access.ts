import { mayReadFeatureFlagSettings } from "@/app/api/feature-flags/settings/authorize";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { hasPermission } from "@/lib/authorization/permissions";
import { resolveRequestContext } from "@/modules/auth";

/**
 * What the delegated flag screen asks of a caller, in the same pairing
 * `src/app/api/feature-flags/settings/authorize.ts` applies to the routes
 * behind it (PRD §21.3, §63; #52).
 *
 * A file of its own, mirroring `src/app/platform/feature-flags/access.ts`: the
 * two screens ask the same question of two different authorities, and one home
 * each keeps the pair readable side by side.
 *
 * The UX half, and only that. Both routes refuse the same caller
 * independently, on their own checks (CODING_STANDARDS 1.6) — hiding a toggle
 * is not what stops anybody. What it does stop is handing an administrator a
 * list they cannot change and letting them discover it one refused write at a
 * time.
 */

export type DelegatedFlagAccess = {
  /** Whether this caller may adopt or drop a capability (§21.3). */
  readonly mayUpdate: boolean;
};

/**
 * The caller's standing in their own municipality, or `null` when they have
 * none.
 *
 * Both halves of authorization: the permission answers *may they do this at
 * all* and the scope answers *which rows* (§22.1, CODING_STANDARDS 1.3). A
 * flag row for a municipality carries no `barangay_id`, so a barangay-scoped
 * actor reaches no municipality-wide row and so reaches no page — otherwise
 * they would be handed toggles whose every save the route refuses. An absent
 * scope denies rather than widens (1.4).
 *
 * `org:feature_flag:read` and `org:feature_flag:update` are asked separately
 * because §21.3 grants them separately: an actor who may see what their
 * municipality has adopted without adopting another sees the list and no
 * toggles, and neither the page nor the route changes to allow it.
 *
 * Every refusal collapses into one `null`. A resolution that refused, and a
 * hostname that names no municipality, are a signed-in visitor on the
 * platform's own hostname or on a hostname belonging to nobody, and neither
 * may learn anything about a municipality from which page they were served
 * (§15, CODING_STANDARDS 7.2).
 */
export async function delegatedFlagAccess(): Promise<DelegatedFlagAccess | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    return null;
  }

  const { context } = resolution;

  if (!mayReadFeatureFlagSettings(context)) {
    return null;
  }

  return { mayUpdate: hasPermission(context, "org:feature_flag:update") };
}
