import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireMunicipalityWideScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import {
  hasPermission,
  requirePermission,
  type OrganizationPermission,
} from "@/lib/authorization/permissions";

/**
 * What the two delegated flag handlers require of a caller, in §62's order, so
 * the read and the write cannot drift into requiring different things of the
 * same row (PRD §36, #52).
 *
 * All three checks, and CODING_STANDARDS 1.3's pairing: the request must name
 * a tenant — and the tenant is the hostname's, which is the only municipality
 * either handler can reach (1.1) — the actor must hold the permission, *may
 * they do this at all*, and their scope must reach the row, *which ones*.
 *
 * A flag row for a municipality belongs to the municipality as a whole and
 * carries no `barangay_id`, so the scope check is
 * `requireMunicipalityWideScope`; the reasoning is with the helper.
 *
 * The permission is checked before the flag key is looked at, deliberately: an
 * actor who may not configure flags is refused whatever they named, so the
 * refusal cannot be used to probe which keys exist (CODING_STANDARDS 7.2).
 *
 * Neither of these authorizes the *use* of a capability. A flag decides
 * whether one exists for a tenant, and the feature behind it still checks its
 * own permission before it acts (§33, CODING_STANDARDS 1.5).
 */

function requireFeatureFlagAdministrator(
  context: RequestContext,
  permission: OrganizationPermission,
): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, permission);

  return requireMunicipalityWideScope(tenant);
}

/** Reading the tenant's delegable flags: §21.3's `org:feature_flag:read`. */
export function requireFeatureFlagReader(context: RequestContext): ScopedRequestContext {
  return requireFeatureFlagAdministrator(context, "org:feature_flag:read");
}

/**
 * Changing one: §21.3's `org:feature_flag:update`, which reading does not
 * imply. The two are separate grants, so a role that may see which
 * capabilities the municipality has adopted without adopting another can exist
 * without either handler changing (§21.3, CODING_STANDARDS 1.6).
 */
export function requireFeatureFlagEditor(context: RequestContext): ScopedRequestContext {
  return requireFeatureFlagAdministrator(context, "org:feature_flag:update");
}

/**
 * The read's pairing as a boolean, for the delegated flag screen and
 * navigation shell (§21.3, §22.1, §63).
 *
 * Beside `requireFeatureFlagReader` so the page, the navigation shell and the
 * route cannot drift on the permission or the municipality-wide scope
 * (CODING_STANDARDS 1.3, 1.6).
 */
export function mayReadFeatureFlagSettings(context: RequestContext): boolean {
  return (
    hasPermission(context, "org:feature_flag:read") &&
    context.scope?.kind === "MUNICIPALITY"
  );
}
