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
 * What the barangay handlers require of a caller, in §62's order, so the read
 * and the three writes cannot drift into requiring different things of the same
 * rows (PRD §55, §21.3; #57).
 *
 * All three checks, and CODING_STANDARDS 1.3's pairing: the request must name a
 * tenant — and the tenant is the hostname's, which is the only municipality any
 * of these handlers can reach (1.1) — the actor must hold the permission, *may
 * they do this at all*, and their scope must reach the rows, *which ones*.
 *
 * The scope check is `requireMunicipalityWideScope`, and this is the case it was
 * written for: a barangay is the municipality's own record and not any single
 * barangay's, so the authority to create one is the municipality's. A
 * barangay-scoped actor is refused rather than served their own row — the table
 * carries no `barangay_id` to narrow by, and treating a row without one as
 * everyone's row is precisely the silent match-everything
 * CODING_STANDARDS 1.4 warns about. An absent scope is refused before this,
 * by `requireScope`.
 *
 * The permission is checked before any id or body is looked at, deliberately:
 * an actor who may not manage barangays is refused whatever they named, so the
 * refusal cannot be used to probe which barangays exist
 * (CODING_STANDARDS 7.2).
 */

function requireBarangayAdministrator(
  context: RequestContext,
  permission: OrganizationPermission,
): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, permission);

  return requireMunicipalityWideScope(tenant);
}

/** Reading the municipality's roster: §21.3's `org:barangay:read`. */
export function requireBarangayReader(
  context: RequestContext,
): ScopedRequestContext {
  return requireBarangayAdministrator(context, "org:barangay:read");
}

/**
 * Adding one: §21.3's `org:barangay:create`, which reading does not imply and
 * which updating does not imply either. All three are separate grants, so a
 * role that may correct a barangay's phone number without being able to invent
 * a new unit can exist without a handler changing (§21.3,
 * CODING_STANDARDS 1.6).
 */
export function requireBarangayCreator(
  context: RequestContext,
): ScopedRequestContext {
  return requireBarangayAdministrator(context, "org:barangay:create");
}

/**
 * Correcting one, or moving it in or out of accepting new records: §21.3's
 * `org:barangay:update`.
 *
 * Deactivation shares this permission rather than having one of its own,
 * because §21.3 declares no fourth barangay grant — it is a status change and
 * never a delete (§47), so the permission that corrects a barangay's details is
 * the permission that stops it taking new records. The audit trail is what
 * tells the two apart afterwards, by the event each one writes (§37).
 */
export function requireBarangayEditor(
  context: RequestContext,
): ScopedRequestContext {
  return requireBarangayAdministrator(context, "org:barangay:update");
}

/**
 * The read's pairing as a boolean, for the management screen and navigation
 * shell (§21.3, §22.1, §63).
 *
 * Beside `requireBarangayReader` so the page, the navigation shell and the
 * route cannot drift on the permission or the municipality-wide scope
 * (CODING_STANDARDS 1.3, 1.6).
 */
export function mayReadBarangays(context: RequestContext): boolean {
  return (
    hasPermission(context, "org:barangay:read") &&
    context.scope?.kind === "MUNICIPALITY"
  );
}
