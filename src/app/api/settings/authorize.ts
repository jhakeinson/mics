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
 * What the settings handlers require of a caller, in §62's order, so a read
 * and a write cannot drift into requiring different things of the same rows
 * (PRD §21.3, §40, §58; #76, ADR-0021).
 *
 * All three checks, and CODING_STANDARDS 1.3's pairing: the request must name
 * a tenant — and the tenant is the hostname's, which is the only municipality
 * either handler can reach (1.1) — the actor must hold the permission, *may
 * they do this at all*, and their scope must reach the rows, *which ones*.
 *
 * A `system_settings` row for a municipality belongs to the municipality as a
 * whole and carries no `barangay_id`, so the scope check is
 * `requireMunicipalityWideScope`; the reasoning is with the helper. A barangay
 * administrator is refused twice over — they hold neither `org:setting:*` key
 * and their scope reaches no municipality-wide row — and each refusal would
 * stand without the other.
 */

function requireSettingsAccess(
  context: RequestContext,
  permission: OrganizationPermission,
): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, permission);

  return requireMunicipalityWideScope(tenant);
}

/** Reading the municipality's settings: §21.3's `org:setting:read`. */
export function requireSettingsReader(context: RequestContext): ScopedRequestContext {
  return requireSettingsAccess(context, "org:setting:read");
}

/**
 * Changing one: §21.3's `org:setting:update`, which reading does not imply.
 *
 * The two are separate grants because §21.3 makes them so, and the role that
 * needs the difference already exists: a municipal employee may read the
 * threshold that produced a Senior classification and may not move it
 * (ADR-0021). Writing them out here is what lets that be a line in the matrix
 * rather than a branch in a handler.
 */
export function requireSettingsEditor(context: RequestContext): ScopedRequestContext {
  return requireSettingsAccess(context, "org:setting:update");
}

/**
 * The same two questions as booleans, for the surface that has a second answer
 * to give.
 *
 * A page renders something else rather than refusing (§63), so it needs the
 * predicate rather than the throw — and it should ask it *here* rather than in
 * the page, so the two surfaces of one module cannot answer a caller
 * differently (CODING_STANDARDS 1.3, 1.6).
 *
 * The scope half is spelled out rather than derived from
 * `requireMunicipalityWideScope`, which is the one place this file restates a
 * rule instead of sharing it: that helper answers with a throw and a narrowed
 * type, and there is no boolean form of it to call. It is the same comparison
 * five other `access.ts` files make. The drift it risks is real but bounded —
 * a page that said yes where the route says no would offer a form whose every
 * save is refused, which is a worse page and not a hole, because the route
 * still refuses independently (§63).
 */
function maySettings(context: RequestContext, permission: OrganizationPermission): boolean {
  return hasPermission(context, permission) && context.scope?.kind === "MUNICIPALITY";
}

export function mayReadSettings(context: RequestContext): boolean {
  return maySettings(context, "org:setting:read");
}

export function mayUpdateSettings(context: RequestContext): boolean {
  return maySettings(context, "org:setting:update");
}
