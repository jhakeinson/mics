import { mayExportAuditTrail, mayReadAuditHistory } from "@/app/api/audit-logs/authorize";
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
export async function auditViewerAccess(): Promise<AuditViewerAccess | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    return null;
  }

  return {
    readable: mayReadAuditHistory(resolution.context),
    exportable: mayExportAuditTrail(resolution.context),
    municipalityWide: resolution.context.scope?.kind === "MUNICIPALITY",
  };
}

export type AuditViewerAccess = {
  /** Whether §21.3's grant and §22.1's scope are both there — the pairing the
   * route behind the page requires of the same reader. */
  readonly readable: boolean;
  /**
   * Whether §54's *Export CSV* control is offered (§21.3, §54, §63; #133).
   *
   * `mayExportAuditTrail` rather than a copy of it, so the screen cannot offer
   * a download the route refuses nor withhold one it would serve — and so that
   * the *scope* half cannot be forgotten here either (CODING_STANDARDS 1.3,
   * 1.6).
   *
   * Strictly narrower than `readable` and kept apart from it because §21.3
   * makes them different questions: a barangay administrator holds
   * `org:audit:read` and **not** `org:report:export`, so they read the trail
   * on screen and are offered no file. Folding the two into one flag would
   * either hide the viewer from them or offer them a 403.
   */
  readonly exportable: boolean;
  /**
   * Whether their scope is the whole municipality, and therefore whether §46's
   * barangay filter is a control that means anything to them (§22.1, §61;
   * #107).
   *
   * Not a permission and not paired with one, which is why it sits apart from
   * `readable`: it is the *scope* half of authorization on its own
   * (CODING_STANDARDS 1.3), and what it decides is whether a selector is
   * rendered. A barangay-scoped reader would be offered a control whose every
   * value but one answers with nothing, because `auditBarangayFilter` `and`s
   * the filter on top of their scope rather than replacing it — which is the
   * enforcement, here as everywhere (CODING_STANDARDS 1.6).
   *
   * `?.` because a context with no scope at all is possible in the type and is
   * already `readable: false` by `mayReadAuditHistory`'s own second clause;
   * spelling it here keeps the two answers from depending on each other's
   * order.
   */
  readonly municipalityWide: boolean;
};
