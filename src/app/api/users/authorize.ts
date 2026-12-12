import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireMunicipalityWideScope,
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import {
  hasPermission,
  requirePermission,
  type OrganizationPermission,
} from "@/lib/authorization/permissions";

/**
 * What §56's handlers require of a caller, in §62's order, so the read and the
 * two writes cannot drift into requiring different things of the same rows
 * (PRD §56, §21.3; #61).
 *
 * CODING_STANDARDS 1.3's pairing throughout: the request must name a tenant —
 * and the tenant is the hostname's, which is the only municipality any of these
 * handlers can reach (1.1) — the actor must hold the permission, *may they do
 * this at all*, and their scope must reach the rows, *which ones*.
 *
 * The scope check is not the same for the read as for the writes, and that is
 * §21.3 rather than an inconsistency. `org:user:read` is granted to
 * `barangay_admin` as well as to `municipal_admin`, so a barangay administrator
 * may see a staff list — their own barangay's, which is what `actorScoped`
 * narrows the query to (§61). The writes are the municipality's: membership is
 * the municipality's to grant (§56), the row being changed carries the barangay
 * rather than belonging to one, and a barangay-scoped actor holds none of
 * `org:user:update` or `org:user:deactivate` anyway. They meet
 * `requireMunicipalityWideScope`, so the municipality-wide surface is refused
 * to them by the scope check as well as by the permission — either alone would
 * be one check, and 1.3 asks for both.
 *
 * The permission is checked before any id or body is looked at, deliberately:
 * an actor who may not manage users is refused whatever they named, so the
 * refusal cannot be used to probe which users exist (CODING_STANDARDS 7.2).
 */

/**
 * Reading the municipality's staff: §21.3's `org:user:read`.
 *
 * `requireScope` and not `requireMunicipalityWideScope`, for the reason above.
 * An absent scope — a barangay role with no barangay assigned (§56.1) — is
 * refused, which is the correct reading of an unassigned role rather than a gap
 * (CODING_STANDARDS 1.4).
 */
export function requireUserReader(context: RequestContext): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:user:read");

  return requireScope(tenant);
}

/**
 * The read's pairing as a boolean, for the staff management screen and
 * navigation shell (§21.3, §22.1, §63).
 *
 * Beside `requireUserReader` so the page, the navigation shell and the route
 * cannot drift on the permission or scope check (CODING_STANDARDS 1.3, 1.4,
 * 1.6).
 */
export function mayReadUsers(context: RequestContext): boolean {
  return hasPermission(context, "org:user:read") && context.scope !== null;
}

function requireUserAdministrator(
  context: RequestContext,
  permission: OrganizationPermission,
): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, permission);

  return requireMunicipalityWideScope(tenant);
}

/**
 * Setting someone's role and barangay: §21.3's `org:user:update`, which
 * reading does not imply.
 *
 * One permission for §56.1's one operation, because it *is* one operation: the
 * role and the barangay are set together and there is no grant in §21.3 that
 * separates them.
 */
export function requireUserAssigner(context: RequestContext): ScopedRequestContext {
  return requireUserAdministrator(context, "org:user:update");
}

/**
 * Closing an account or opening it again: §21.3's `org:user:deactivate`.
 *
 * Its own grant rather than sharing `org:user:update`, unlike §55's barangay
 * activation, because §21.3 declares it separately — closing somebody's access
 * is not the same authority as correcting their scope. Both directions share
 * it: reactivation an administrator cannot reach is a deactivation they cannot
 * undo, which is what §56.2's "brings someone back from leave" rules out.
 */
export function requireUserDeactivator(context: RequestContext): ScopedRequestContext {
  return requireUserAdministrator(context, "org:user:deactivate");
}

/**
 * The same questions as booleans, for the caller that has a second answer to
 * give: the management screen renders no control for an action its caller may
 * not perform (§63, CODING_STANDARDS 1.6).
 *
 * Beside the refusals they mirror, so the two cannot drift — a page that
 * checked the permission and forgot the scope would offer a form whose every
 * submission the route refuses (§22.1, CODING_STANDARDS 1.3, 1.4). Hiding a
 * control is a UX decision either way; the route handler is the enforcement.
 */
export type UserManagementAccess = {
  readonly mayInvite: boolean;
  readonly mayAssign: boolean;
  readonly mayDeactivate: boolean;
};

/**
 * `mayInvite` mirrors `requireUserInviter`, which lives beside the invitation
 * route rather than here — the permission and the municipality-wide scope, the
 * same pair, read as booleans. It is derived here rather than in the screen so
 * §56's page and §56.1's handler cannot come to different readings of the same
 * grants: `org:barangay_admin` holds `org:user:read` and not `org:user:invite`
 * (§21.3), so they see the staff list and no invite control, and the route
 * refuses them independently either way (§63, CODING_STANDARDS 1.6).
 */
export function userManagementAccess(context: RequestContext): UserManagementAccess {
  const municipalityWide = context.scope?.kind === "MUNICIPALITY";

  return {
    mayInvite: municipalityWide && hasPermission(context, "org:user:invite"),
    mayAssign: municipalityWide && hasPermission(context, "org:user:update"),
    mayDeactivate: municipalityWide && hasPermission(context, "org:user:deactivate"),
  };
}
