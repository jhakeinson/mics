import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { hasPermission } from "@/lib/authorization/permissions";
import { resolveRequestContext } from "@/modules/auth";

/**
 * What the barangay management screen asks of a caller, in the same pairing
 * `src/app/api/barangays/authorize.ts` applies to the routes behind it
 * (PRD §55, §21.3, §63; #57).
 *
 * A file of its own, mirroring `src/app/settings/feature-flags/access.ts`: the
 * settings screens ask the same shape of question of different grants, and one
 * home each keeps them readable side by side.
 *
 * The UX half, and only that. Every route refuses the same caller
 * independently, on its own checks (CODING_STANDARDS 1.6, §63) — hiding a form
 * is not what stops anybody. What it does stop is handing an administrator a
 * roster with an "Add barangay" form whose every submission the route refuses,
 * which §63 and CODING_STANDARDS 1.6 both ask us not to do.
 */

export type BarangayAccess = {
  /** Whether this caller may add a barangay (§21.3's `org:barangay:create`). */
  readonly mayCreate: boolean;
  /**
   * Whether they may correct one, or move it in or out of accepting new
   * records (§21.3's `org:barangay:update`).
   */
  readonly mayUpdate: boolean;
};

/**
 * The caller's standing in their own municipality, or `null` when they have
 * none.
 *
 * Both halves of authorization: the permission answers *may they do this at
 * all* and the scope answers *which rows* (§22.1, CODING_STANDARDS 1.3). A
 * barangay is the municipality's own record and carries no `barangay_id`, so a
 * barangay-scoped actor reaches no row here and so reaches no page — otherwise
 * they would be handed a roster whose every action the route refuses. An absent
 * scope denies rather than widens (1.4).
 *
 * The three grants are asked separately because §21.3 grants them separately: an
 * actor who may read the roster without adding to it sees it without a form,
 * and neither the page nor the routes change to allow that.
 *
 * Every refusal collapses into one `null`. A resolution that refused, and a
 * hostname that names no municipality, are a signed-in visitor on the
 * platform's own hostname or on a hostname belonging to nobody, and neither may
 * learn anything about a municipality from which page they were served (§15,
 * CODING_STANDARDS 7.2).
 */
export async function barangayAccess(): Promise<BarangayAccess | null> {
  const resolution = await resolveRequestContext();

  if (
    resolution.kind !== "RESOLVED" ||
    !isTenantRequestContext(resolution.context)
  ) {
    return null;
  }

  const { context } = resolution;

  if (
    !hasPermission(context, "org:barangay:read") ||
    context.scope?.kind !== "MUNICIPALITY"
  ) {
    return null;
  }

  return {
    mayCreate: hasPermission(context, "org:barangay:create"),
    mayUpdate: hasPermission(context, "org:barangay:update"),
  };
}
