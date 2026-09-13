import { mayReadDashboard } from "@/app/api/dashboard/authorize";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { resolveRequestContext } from "@/modules/auth";
import { DASHBOARD_FLAG } from "@/modules/dashboard";
import { availableFeature } from "@/modules/feature-flags";

/**
 * What §66's dashboard asks of a caller, in the pairing
 * `src/app/api/dashboard/authorize.ts` applies to the endpoints behind it
 * (PRD §21.3, §22.1, §33, §63, §66; #116).
 *
 * The permission comes from the route's own authorizer rather than from a copy,
 * so the page cannot render widgets the endpoints would refuse nor withhold
 * ones they would answer (CODING_STANDARDS 1.3, 1.6).
 *
 * The UX half, and only that. Every widget endpoint refuses the same caller
 * independently, on its own checks (§63) — hiding a card is not what stops
 * anybody.
 */

export type DashboardAccess = {
  /**
   * Whether this caller may read figures about this municipality (§21.3's
   * `org:report:read`, paired with a scope to read them over).
   */
  readonly mayRead: boolean;
};

/**
 * The caller's standing on the dashboard, or `null` when this municipality has
 * no dashboard at all.
 *
 * **The capability is asked before the permission, which is the opposite of the
 * route handler's order, and both are deliberate** (§33, ADR-0013,
 * CODING_STANDARDS 1.5). A handler must never let a flag stand in for a
 * permission, so it authorizes first and its 403 is what proves the flag
 * granted nothing. A page is answering a different question — is there a
 * surface here at all — and the flag is what decides that. A municipality the
 * rollout has not reached has no dashboard for anybody, whatever permissions
 * they hold, which is what "absent rather than empty" means: no markup for a
 * figure is sent, nothing is greyed out, and nothing says "ask your
 * administrator" (§63).
 *
 * Every other refusal collapses into the same `null`. A resolution that
 * refused, and a hostname that names no municipality, are a signed-in visitor
 * on the platform's own hostname or on a hostname belonging to nobody, and
 * neither may learn anything about a municipality from which page they were
 * served (§15, CODING_STANDARDS 7.2).
 *
 * What that 404 hides is *another* municipality's rollout, not this
 * municipality's own from its own staff: `GET /api/feature-flags` publishes
 * every evaluated flag to any member of the tenant, deliberately and without a
 * permission (§32). The argument is `src/app/reports/page.tsx`'s and is not
 * restated here.
 */
export async function dashboardAccess(): Promise<DashboardAccess | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    return null;
  }

  const { context } = resolution;

  if ((await availableFeature(context, DASHBOARD_FLAG)) === null) {
    return null;
  }

  return { mayRead: mayReadDashboard(context) };
}
