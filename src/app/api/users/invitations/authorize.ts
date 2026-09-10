import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireMunicipalityWideScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { requirePermission } from "@/lib/authorization/permissions";

/**
 * What issuing an invitation requires of a caller (PRD §56.1, §21.3; #60).
 *
 * All three checks, in §62's order, and CODING_STANDARDS 1.3's pairing: the
 * request must name a tenant — the hostname's, which is the only municipality
 * this handler can invite into (1.1) — the actor must hold
 * `org:user:invite`, *may they do this at all*, and their scope must reach the
 * municipality, *which rows*.
 *
 * `org:user:invite` and not `org:user:read`: they are separate grants in §21.3
 * and the matrix separates them, which is the point. `org:barangay_admin`
 * holds `read` and not `invite` (`@/lib/authorization/role-matrix`), because
 * membership is the municipality's to grant (§56) — so a barangay
 * administrator may see who their colleagues are and may not add one. There is
 * no `org:user:create` to check, deliberately (§21.3): a route that could
 * bring a user into existence any other way would be working around the
 * permission set rather than using it.
 *
 * The scope check is `requireMunicipalityWideScope`. A membership belongs to
 * the municipality as a whole and to no single barangay — there is no
 * `barangay_id` on it to narrow by, and treating its absence as everyone's row
 * is the silent match-everything CODING_STANDARDS 1.4 warns about. So a
 * barangay-scoped actor is refused rather than allowed to invite into their own
 * unit, and an actor with no scope at all — a barangay role whose barangay has
 * not been assigned, which is exactly the invitee this handler creates — is
 * refused before that, by `requireScope`.
 *
 * The permission is checked before the body is read, so an actor who may not
 * invite is refused whatever address they named and the refusal cannot be used
 * to probe who is already a member (CODING_STANDARDS 7.2).
 */
export function requireUserInviter(context: RequestContext): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:user:invite");

  return requireMunicipalityWideScope(tenant);
}
