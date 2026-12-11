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

/**
 * Asking the platform to check the DNS: §21.3's `org:domain:verify`, which
 * neither reading nor registering implies (#138, criterion 1).
 *
 * A third grant for what looks like a read-shaped act, and §21.3 is right to
 * separate it: a verify writes — it moves the row's status, stamps
 * `verified_at` and, from #139 on, is the step that makes the hostname start
 * serving the tenant. Somebody who may see the list is not thereby somebody who
 * may set that in motion (story 14).
 */
export function requireDomainVerifier(context: RequestContext): ScopedRequestContext {
  return requireDomains(context, "org:domain:verify");
}

/**
 * Nominating one of them primary: §21.3's `org:domain:update` (#141,
 * criterion 1).
 *
 * A fourth grant, and the separation earns its keep here more plainly than
 * anywhere else in the phase: the primary hostname is the address §56.1's
 * invitation names, so somebody who may register a domain is not thereby
 * somebody who may redirect where every invitation this municipality sends
 * points (story 14).
 */
export function requireDomainPromoter(context: RequestContext): ScopedRequestContext {
  return requireDomains(context, "org:domain:update");
}

/**
 * Retiring one: §21.3's `org:domain:remove`, which none of the other four
 * imply (#141, criterion 1).
 *
 * The only one of the five that takes an address *away*, and the reason §21.3
 * spells a fifth key rather than folding removal into `update`: a mistaken
 * removal makes a municipality unreachable at an address their residents have
 * bookmarked, and it is the grant a municipality is most likely to want held by
 * fewer people than hold the rest.
 */
export function requireDomainRemover(context: RequestContext): ScopedRequestContext {
  return requireDomains(context, "org:domain:remove");
}

/**
 * The read's pairing as a boolean, for the domain settings page and navigation
 * shell (§21.3, §22.1, §63).
 *
 * Beside `requireDomainReader` so the page, the navigation shell and the route
 * cannot drift on the permission or the municipality-wide scope
 * (CODING_STANDARDS 1.3, 1.6).
 */
export function mayReadDomains(context: RequestContext): boolean {
  return (
    hasPermission(context, "org:domain:read") &&
    context.scope?.kind === "MUNICIPALITY"
  );
}
