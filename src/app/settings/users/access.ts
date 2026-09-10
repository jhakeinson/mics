import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { hasPermission } from "@/lib/authorization/permissions";
import { resolveRequestContext } from "@/modules/auth";

import { userManagementAccess, type UserManagementAccess } from "@/app/api/users/authorize";

/**
 * What §56's management screen asks of a caller, in the same pairing
 * `src/app/api/users/authorize.ts` applies to the routes behind it (PRD §56,
 * §21.3, §63; #61).
 *
 * The UX half, and only that. Every route refuses the same caller
 * independently, on its own checks (CODING_STANDARDS 1.6, §63) — hiding a
 * control is not what stops anybody. What it does stop is handing an
 * administrator a staff list whose every button the route refuses, which §63
 * and CODING_STANDARDS 1.6 both ask us not to do.
 *
 * The write half is not re-derived here: it is `userManagementAccess`, beside
 * the refusals it mirrors, so the page and the routes cannot drift into
 * different readings of the same grants. This file adds only the question the
 * routes answer by refusing — *may this caller see the screen at all*.
 */

export type UserAccess = UserManagementAccess & {
  /**
   * Whether the caller sees the municipality's whole staff or only their own
   * barangay's (§21.3, §61).
   *
   * The query decides it — `actorScoped` narrows by the actor's scope — and the
   * page needs to know so its heading and its filters describe the list it
   * actually got. A barangay administrator offered a "Barangay" filter across a
   * municipality it cannot see would be offered a filter with one legal value.
   */
  readonly municipalityWide: boolean;
};

/**
 * The caller's standing in their own municipality, or `null` when they have
 * none.
 *
 * Both halves of authorization: the permission answers *may they do this at
 * all* and the scope answers *which rows* (§22.1, CODING_STANDARDS 1.3). An
 * absent scope denies rather than widens (1.4) — a barangay role with no
 * barangay assigned reaches no rows, so it reaches no page.
 *
 * `org:user:read` alone is enough to be served, deliberately: §21.3 grants it
 * to `barangay_admin`, who may see their barangay's staff and change none of
 * them. They get the list without the controls.
 *
 * Every refusal collapses into one `null`. A resolution that refused, and a
 * hostname that names no municipality, are a signed-in visitor on the
 * platform's own hostname or on a hostname belonging to nobody, and neither may
 * learn anything about a municipality from which page they were served (§15,
 * CODING_STANDARDS 7.2).
 */
export async function userAccess(): Promise<UserAccess | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    return null;
  }

  const { context } = resolution;

  if (!hasPermission(context, "org:user:read") || context.scope === null) {
    return null;
  }

  return {
    ...userManagementAccess(context),
    municipalityWide: context.scope.kind === "MUNICIPALITY",
  };
}
