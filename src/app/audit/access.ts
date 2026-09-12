import { mayReadAuditHistory } from "@/app/api/audit-logs/authorize";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { resolveRequestContext } from "@/modules/auth";

/**
 * What §46's viewer asks of a caller, in the pairing
 * `src/app/api/audit-logs/authorize.ts` applies to the route behind it
 * (PRD §21.3, §22.1, §63; #106).
 *
 * `mayReadAuditHistory` rather than a copy of it, so the screen cannot offer a
 * trail the endpoint would refuse nor withhold one it would serve — and so
 * that the *scope* half cannot be forgotten here: a page that checked the
 * permission alone would render a viewer whose every read is refused
 * (CODING_STANDARDS 1.3, 1.4, 1.6).
 *
 * **No capability, and that is the decision rather than an omission.** #102
 * took the `advanced_reports` gate off §46's trail — accountability is not an
 * optional depth of reporting (ADR-0023) — so there is no flag to ask about
 * here and no 404 branch for one. `/reports` still asks, because *that* page
 * is the capability; this one is not.
 *
 * A `null` is therefore only ever the request having no tenant at all: a
 * resolution that refused, or a hostname belonging to nobody. Neither may learn
 * anything about a municipality from which page they were served (§15,
 * CODING_STANDARDS 7.2), so both collapse into the same answer.
 */
export async function auditViewerAccess(): Promise<{ readable: boolean } | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    return null;
  }

  return { readable: mayReadAuditHistory(resolution.context) };
}
