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
 * What the two branding handlers require of a caller, in §62's order, so a
 * read and a write cannot drift into requiring different things of the same
 * row.
 *
 * All three checks, and CODING_STANDARDS 1.3's pairing: the request must name
 * a tenant, the actor must hold the permission — *may they do this at all* —
 * and their scope must reach the row — *which ones*.
 *
 * Branding belongs to the municipality as a whole, so the scope check is
 * `requireMunicipalityWideScope` and a barangay-scoped actor is refused; the
 * reasoning is with the helper.
 */

function requireBranding(
  context: RequestContext,
  permission: OrganizationPermission,
): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, permission);

  return requireMunicipalityWideScope(tenant);
}

/** Reading branding: §21.3's `org:branding:read`. */
export function requireBrandingReader(context: RequestContext): ScopedRequestContext {
  return requireBranding(context, "org:branding:read");
}

/**
 * Changing branding: §21.3's `org:branding:update`, which reading does not
 * imply. The two are separate grants, and writing them out here is what lets a
 * role that may look at the palette but not publish one exist without a
 * handler changing.
 */
export function requireBrandingEditor(context: RequestContext): ScopedRequestContext {
  return requireBranding(context, "org:branding:update");
}

/**
 * The write's pairing as a boolean, for the branding editor and the navigation
 * shell (§21.3, §22.1, §63).
 *
 * Beside `requireBrandingEditor` so the page, the navigation shell and the
 * `PATCH` route cannot drift into different readings of the same grant and
 * municipality-wide scope (CODING_STANDARDS 1.3, 1.6).
 */
export function mayEditBranding(context: RequestContext): boolean {
  return (
    hasPermission(context, "org:branding:update") &&
    context.scope?.kind === "MUNICIPALITY"
  );
}
