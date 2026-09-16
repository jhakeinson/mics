import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireMunicipalityWideScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import {
  requirePermission,
  type OrganizationPermission,
} from "@/lib/authorization/permissions";

/**
 * What the two domain handlers require of a caller, in §62's order, so a read
 * and a write cannot drift into requiring different things of the same rows
 * (PRD §21.3, §22; ticket #137).
 *
 * All three checks, and CODING_STANDARDS 1.3's pairing: the request must name a
 * tenant — which is also what makes the operation tenant-scoped, since the
 * tenant comes from the hostname and from nothing the caller sent — the actor
 * must hold the permission, *may they do this at all*, and their scope must
 * reach the rows, *which ones*.
 *
 * A municipality's hostnames belong to the municipality as a whole: there is no
 * `barangay_id` on `municipality_domains`, and where a tenant is *served* is not
 * a barangay's decision. So the scope check is `requireMunicipalityWideScope`
 * and a barangay-scoped actor is refused even holding the permission; the
 * reasoning is with the helper.
 */

function requireDomains(
  context: RequestContext,
  permission: OrganizationPermission,
): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, permission);

  return requireMunicipalityWideScope(tenant);
}

/** Listing the tenant's own domains: §21.3's `org:domain:read`. */
export function requireDomainReader(context: RequestContext): ScopedRequestContext {
  return requireDomains(context, "org:domain:read");
}

/**
 * Registering one: §21.3's `org:domain:create`, which reading does not imply.
 *
 * Separate grants, written out here, because §21.3 declares five `org:domain:*`
 * keys rather than one: where a municipality is served is the kind of change
 * story 14 wants restricted even among people who may look at the list.
 */
export function requireDomainRegistrar(context: RequestContext): ScopedRequestContext {
  return requireDomains(context, "org:domain:create");
}
