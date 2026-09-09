import { resolvePlatformAccess } from "@/lib/auth/platform";
import { resolveRequestContext, readIsSuperAdmin } from "@/modules/auth";

/**
 * What §36's administration screens ask of a caller, in the same pairing
 * `platformRoute` applies to the routes behind them (PRD §21.4, §63).
 *
 * The UX half, and only that. Every route these pages read and write refuses
 * the same caller independently, on its own check against Clerk
 * (CODING_STANDARDS 1.6) — hiding a toggle is not what stops anybody. What it
 * does stop is handing an administrator a rollout they cannot change and
 * letting them discover it one refused write at a time.
 *
 * `platform.feature_flag.read` and `platform.feature_flag.update` are asked
 * separately because §21.4 grants them separately: a narrower platform role
 * than today's could see a rollout without staging one, and then the page
 * renders the status and none of the controls without a line changing here.
 *
 * `readIsSuperAdmin` is called on this render and its answer is not kept:
 * §21.1 requires the grant verified server-side on every platform-scoped
 * operation, and a page is one. It is the same read `platformRoute` makes a
 * moment later for the API call this page issues.
 */

export type FeatureFlagAdministrationAccess = {
  /** Whether this caller may stage a rollout, or only read one (§21.4). */
  readonly mayUpdate: boolean;
};

/**
 * The caller's platform standing, or `null` when they have none.
 *
 * Every refusal collapses into that one `null` on purpose. A resolution that
 * refused, an organization member on a tenant's hostname, and a signed-in user
 * with no platform grant all learn the same thing about the platform's rollout
 * — nothing — which is the reading `PLATFORM_REFUSAL_CODE` already takes for
 * the routes (§15, CODING_STANDARDS 7.2).
 */
export async function featureFlagAdministrationAccess(): Promise<FeatureFlagAdministrationAccess | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED") {
    return null;
  }

  const { municipalityId, organizationId, clerkUserId } = resolution.context;
  const isSuperAdmin = await readIsSuperAdmin(clerkUserId);
  const request = { isSuperAdmin, municipalityId, organizationId };

  if (resolvePlatformAccess({ ...request, permission: "platform.feature_flag.read" }).kind !== "GRANTED") {
    return null;
  }

  return {
    mayUpdate:
      resolvePlatformAccess({ ...request, permission: "platform.feature_flag.update" }).kind ===
      "GRANTED",
  };
}
