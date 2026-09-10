import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { findBarangay } from "@/modules/barangays";

import { barangayApplies, BARANGAY_ON_MUNICIPALITY_WIDE_ROLE_MESSAGE } from "./contract";
import { findScopableBarangay } from "./pending-invitations";

/**
 * §56.1's rules about a barangay beside a role, checked against rows rather
 * than against the request (PRD §14, §22.1, §47, §56.1).
 *
 * Shared by the surfaces that name a barangay for somebody: §56.1's
 * assignment, which moves an existing member; #66's invitation, which chooses
 * where a colleague will land before they exist; and #68's platform-initiated
 * invitation, which does the same into a municipality it names. One file rather
 * than three copies, because the rules are the same rules — an invitation that
 * let a barangay through on a rule the assignment refuses would be a back door
 * around it, which is the thing #66 must not become (ADR-0017).
 *
 * The two functions below differ in *how the municipality is known* and in
 * nothing else. That difference is not a detail to be abstracted away: a
 * request-time caller has a hostname-resolved tenant and may take it from
 * nowhere else (§14, CODING_STANDARDS 1.1), and a platform caller has no tenant
 * at all (§20.2) and names one. Every refusal, and every sentence a refusal is
 * reported with, is shared.
 */

/**
 * The messages, in one place because two functions raise them and the operator
 * meeting one on either surface is meeting the same rule.
 *
 * "this municipality's" and not "the municipality's" on the platform surface
 * too: a platform administrator has already chosen which municipality they are
 * inviting into, so the demonstrative names the one on screen either way.
 */
const NOT_THIS_MUNICIPALITYS = "Choose one of this municipality's barangays.";
const DEACTIVATED =
  "This barangay is deactivated and no longer accepts records, so nobody can be assigned to it.";

/**
 * Whether the role and the barangay may be named together at all (§22.1).
 *
 * The one rule that needs no rows, so it is checked before either function
 * reaches a query — and the only rule the browser's own parse of the contract
 * can produce for itself.
 */
function requireBarangayApplies(role: string, barangayId: string): void {
  if (!barangayApplies(role)) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "A barangay was supplied for a municipality-wide role",
      logFields: { role, barangayId },
      fieldErrors: { barangayId: BARANGAY_ON_MUNICIPALITY_WIDE_ROLE_MESSAGE },
    });
  }
}

/**
 * Refuses a barangay that means nothing, names another municipality's row, or
 * no longer accepts records.
 *
 * A barangay on a municipality-wide role is meaningless and is refused rather
 * than stored — the role already reaches every barangay's rows, so the column
 * would narrow nothing and a later reader would have to decide how to ignore
 * it.
 *
 * The id must name one of *this* municipality's barangays, and an active one.
 * The lookup goes through the barangays repository, so the tenant predicate is
 * the same one that screen is built on: an id belonging to another municipality
 * simply matches no row (§14, CODING_STANDARDS 1.1, 1.2) and is refused
 * identically to an id naming nothing at all, which is what §15 and
 * CODING_STANDARDS 7.2 require — the refusal must not confirm that the barangay
 * exists somewhere else.
 *
 * Every refusal is field-level (§85, ADR-0015): the correction is to the
 * barangay the administrator picked, and a bare 409 would leave the form with a
 * message it cannot attach to anything.
 */
export async function requireScopableBarangay(
  context: TenantRequestContext,
  db: SchemaDatabase,
  { role, barangayId }: { readonly role: string; readonly barangayId: string | null },
): Promise<void> {
  if (barangayId === null) {
    return;
  }

  requireBarangayApplies(role, barangayId);

  const barangay = await findBarangay(context, db, barangayId);

  if (barangay === null) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The barangay named by an assignment is not this municipality's",
      logFields: { barangayId },
      fieldErrors: { barangayId: NOT_THIS_MUNICIPALITYS },
    });
  }

  if (barangay.status !== "ACTIVE") {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The barangay named by an assignment no longer accepts records",
      logFields: { barangayId, barangayStatus: barangay.status },
      fieldErrors: { barangayId: DEACTIVATED },
    });
  }
}

/**
 * The same three refusals, for a municipality named rather than resolved
 * (§21.4; #68).
 *
 * A separate function and not a caller that assembles a `TenantRequestContext`:
 * a platform actor resolves to no tenant and has no mirror row (§20.2), so
 * there is nothing honest to build one from, and building one anyway would make
 * a platform-scoped operation indistinguishable from a municipal
 * administrator's — the boundary §21.4 exists to keep.
 *
 * The row read is `findScopableBarangay`, which is already the explicit-municipality
 * lookup the webhook uses, so the predicate is the same predicate and there is
 * no second query to drift. What it does not produce on its own is §85's
 * field-level refusal, which the platform form needs exactly as the municipal
 * one does — and that is the whole of what this adds.
 *
 * The municipality must already have been resolved by the caller. This function
 * does not check that it exists: it takes an id that named a real, unarchived
 * municipality, and asks only whether the barangay is one of *that*
 * municipality's active rows. A barangay under any other municipality matches
 * no row and is refused identically to one that names nothing at all
 * (§15, CODING_STANDARDS 7.2).
 */
export async function requirePlatformScopableBarangay(
  db: SchemaDatabase,
  municipalityId: string,
  { role, barangayId }: { readonly role: string; readonly barangayId: string | null },
): Promise<void> {
  if (barangayId === null) {
    return;
  }

  requireBarangayApplies(role, barangayId);

  const barangay = await findScopableBarangay(db, municipalityId, barangayId);

  if (barangay === null) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The barangay named by a platform invitation is not that municipality's",
      logFields: { municipalityId, barangayId },
      fieldErrors: { barangayId: NOT_THIS_MUNICIPALITYS },
    });
  }

  if (!barangay.active) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The barangay named by a platform invitation no longer accepts records",
      logFields: { municipalityId, barangayId },
      fieldErrors: { barangayId: DEACTIVATED },
    });
  }
}
