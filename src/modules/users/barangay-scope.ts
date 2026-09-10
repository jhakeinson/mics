import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { findBarangay } from "@/modules/barangays";

import { barangayApplies, BARANGAY_ON_MUNICIPALITY_WIDE_ROLE_MESSAGE } from "./contract";

/**
 * §56.1's rules about a barangay beside a role, checked against rows rather
 * than against the request (PRD §14, §22.1, §47, §56.1).
 *
 * Shared by the two surfaces that now name a barangay for somebody: §56.1's
 * assignment, which moves an existing member, and #66's invitation, which
 * chooses where a colleague will land before they exist. One file rather than
 * two copies, because the rules are the same rules — an invitation that let a
 * barangay through on a rule the assignment refuses would be a back door around
 * it, which is the thing #66 must not become (ADR-0017).
 */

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

  if (!barangayApplies(role)) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "A barangay was supplied for a municipality-wide role",
      logFields: { role, barangayId },
      fieldErrors: { barangayId: BARANGAY_ON_MUNICIPALITY_WIDE_ROLE_MESSAGE },
    });
  }

  const barangay = await findBarangay(context, db, barangayId);

  if (barangay === null) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The barangay named by an assignment is not this municipality's",
      logFields: { barangayId },
      fieldErrors: { barangayId: "Choose one of this municipality's barangays." },
    });
  }

  if (barangay.status !== "ACTIVE") {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The barangay named by an assignment no longer accepts records",
      logFields: { barangayId, barangayStatus: barangay.status },
      fieldErrors: {
        barangayId:
          "This barangay is deactivated and no longer accepts records, so nobody can be assigned to it.",
      },
    });
  }
}
