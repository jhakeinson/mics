import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
  type TenantRequestContext,
} from "@/lib/auth/tenant-request-context";
import {
  requirePermission,
  type OrganizationPermission,
} from "@/lib/authorization/permissions";
import { AppError } from "@/lib/errors/app-error";

/**
 * What the two branding handlers require of a caller, in §62's order, so a
 * read and a write cannot drift into requiring different things of the same
 * row.
 *
 * All three checks, and CODING_STANDARDS 1.3's pairing: the request must name
 * a tenant, the actor must hold the permission — *may they do this at all* —
 * and their scope must reach the row — *which ones*.
 */

/**
 * Branding belongs to the municipality as a whole, so only a municipality-wide
 * scope reaches it (§22, CODING_STANDARDS 1.3).
 *
 * A barangay-scoped actor is refused rather than served: `municipality_branding`
 * carries no `barangay_id`, and treating a row without one as everyone's row is
 * precisely the silent match-everything CODING_STANDARDS 1.4 warns about. An
 * absent scope — every barangay role until Phase 5 assigns one (§56.1) — is
 * refused by `requireScope` before this is reached.
 *
 * `FORBIDDEN`, not `NOT_FOUND`: the actor is a member of this municipality and
 * already knows it exists, so refusing them discloses nothing about another
 * tenant (CODING_STANDARDS 7.2).
 */
function requireMunicipalityWideScope(context: TenantRequestContext): ScopedRequestContext {
  const scoped = requireScope(context);

  if (scoped.scope.kind !== "MUNICIPALITY") {
    throw new AppError("FORBIDDEN", {
      detail: "A barangay-scoped actor reaches no municipality-wide row",
      logFields: { refusalReason: "SCOPE_NOT_MUNICIPALITY_WIDE", actorRole: scoped.actorRole },
    });
  }

  return scoped;
}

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
