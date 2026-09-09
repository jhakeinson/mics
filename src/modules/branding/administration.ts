import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import type { UpdateBrandingInput } from "./contract";
import { applyBrandingPatch, lockBranding, type BrandingRecord } from "./repository";

/**
 * Changing a municipality's appearance (PRD §17, §19), which is one operation
 * and one transaction.
 *
 * The mutation and its audit row commit or roll back together (§84,
 * CODING_STANDARDS 4.2). Story 16 is the reason it matters here rather than
 * being a rule applied uniformly: a visual change to a government portal that
 * nobody can attribute is exactly the change nobody notices happening.
 */

/** §46's entity type, in the domain's vocabulary (CODING_STANDARDS 9.3). */
export const BRANDING_ENTITY_TYPE = "branding";

/** §37's naming, for the one event this module writes. */
export const BRANDING_UPDATED = "branding.updated";

/**
 * Applies a validated patch and audits exactly what moved.
 *
 * The diff is built from the *patch* rather than from the updated row: the row
 * carries columns no edit touched and an `updated_at` every edit bumps, and
 * `previous_values`, `new_values` and `changed_fields` are meant to name the
 * fields the administrator changed (§46). `buildAuditDiff` then drops the keys
 * that were sent but were already equal, so re-submitting an unchanged form
 * records no field change.
 *
 * The colours arrive already validated — the contract refused an unreadable or
 * non-hex one at the boundary (CODING_STANDARDS 2.3, 2.4) — so nothing here
 * re-checks them and nothing unvalidated can reach the row this module writes.
 */
export async function updateBranding(
  context: TenantRequestContext,
  db: SchemaDatabase,
  patch: UpdateBrandingInput,
): Promise<BrandingRecord> {
  return db.transaction(async (tx) => {
    const previous = await lockBranding(context, tx);
    const updated = await applyBrandingPatch(context, tx, patch);

    // The context goes to the writer as it stands: `AuditRequestContext` is a
    // `Pick` of the real one (ADR-0002), so a tenant request already is one —
    // the tenant it names, the role the actor held and the request's
    // correlation id are all the resolved ones.
    await writeAuditLog(context, tx, {
      entityType: BRANDING_ENTITY_TYPE,
      entityId: updated.id,
      action: BRANDING_UPDATED,
      diff: buildAuditDiff(previous, patch),
    });

    return updated;
  });
}
