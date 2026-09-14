import { mayReadDashboard } from "@/app/api/dashboard/authorize";
import {
  isBarangayScoped,
  isTenantRequestContext,
} from "@/lib/auth/tenant-request-context";
import { resolveRequestContext } from "@/modules/auth";
import { DASHBOARD_FLAG } from "@/modules/dashboard";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates";
import { availableFeature } from "@/modules/feature-flags";

/**
 * What §48's dashboard asks of a caller, in the pairing
 * `src/app/api/dashboard/authorize.ts` applies to the endpoints behind it
 * (PRD §21.3, §22.1, §33, §44, §48, §63; #116, #121).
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
  /**
   * Whether §48's potential-duplicates figure has a widget on this page at all
   * (§33, §44; #121).
   *
   * **A capability and not a permission**, which is why it is a second field
   * rather than a second reading of `mayRead`. `duplicate_detection` decides
   * whether this municipality hunts for duplicates; a tenant that does not
   * raises no candidates, so the figure would be a permanent zero reading as
   * *no duplicates* rather than *not looking* — and absent is the honest
   * answer, and already the one that flag gives for the rest of §44 (§63).
   *
   * The permission behind the figure is deliberately *not* folded in here, and
   * the asymmetry with `mayRead` is the point rather than an oversight. §21.3
   * gives `org:report:read` and `org:duplicate:read` to the same four roles, so
   * there is no actor this offers a card to whom the endpoint would refuse; a
   * second permission test here would be a rule the matrix does not state, and
   * would pay for it in a page that can withhold a widget for a reason no route
   * enforces. The endpoint requires both on its own account whatever this
   * decided (§63, CODING_STANDARDS 1.6;
   * `src/app/api/dashboard/authorize.ts`'s `requireDashboardDuplicateReader`).
   */
  readonly hasDuplicateDetection: boolean;
  /**
   * Whether this caller's scope names a single barangay — §49's dashboard
   * rather than §48's (§22.1, §49; #122).
   *
   * **The scope, read off the resolved context, and never off the request.**
   * There is no barangay id here and no parameter for one: a barangay in a
   * query string, a body or an `x-mics-*` header is untrusted input (§14, §80,
   * CODING_STANDARDS 1.1), and this field carries *which kind* of scope rather
   * than which barangay, because the page has no use for the id. Which rows
   * each figure covers is settled in SQL by `actorScoped`, from the same
   * context, before any count is taken.
   *
   * **What it decides is composition and not scope**, which is the distinction
   * the whole of #122 rests on. Every widget on this page is already the
   * caller's: a barangay reader's total, distributions and activity figures
   * cover their barangay because the aggregate was computed under their scope,
   * with no widget told which dashboard it is on
   * (`src/modules/dashboard/repository.ts`). The two figures that are *about*
   * the barangays — §48's coverage count and its population distribution — are
   * the only ones whose barangay-scoped answer says nothing their neighbours do
   * not already say, so the page leaves them out. `./page.tsx` argues that
   * exclusion where it is made.
   *
   * A boolean rather than the `Scope` itself, for that reason: handing the page
   * a barangay id would give it something to pass down, and the moment a widget
   * took one the seam would be in the wrong place.
   */
  readonly scopedToOneBarangay: boolean;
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
 * **Two capabilities are asked, and they decide different things** (#121).
 * `dashboard` decides whether there is a page here at all, and its absence is
 * the `null` above. `duplicate_detection` decides only whether one *widget* is
 * on it, and its absence is a card that is never rendered — the same "absent
 * rather than empty" one step down, and the reason it is a field on the result
 * rather than a second early return.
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

  return {
    mayRead: mayReadDashboard(context),
    /*
      Named after the capability rather than after the widget, because that is
      what it is: a second boolean beside `mayRead` called `duplicates` would
      read as a permission, which is the one thing a flag is not (§33,
      CODING_STANDARDS 1.5).

      Evaluated only once the dashboard itself is known to exist, and after the
      early returns above, so a visitor who is not a member of this
      municipality has none of its flags evaluated for them at all
      (CODING_STANDARDS 7.2). A *member* who may not read figures does reach
      this line, and that discloses nothing: `GET /api/feature-flags` publishes
      every evaluated flag to any member of the tenant without a permission
      (§32). Sequential rather than concurrent with the gate above; both are
      memoized per request by the accessor, so the endpoint asking the same two
      keys costs nothing further.
    */
    hasDuplicateDetection:
      (await availableFeature(context, DUPLICATE_DETECTION_FLAG)) !== null,
    /*
      The route boundary's own predicate rather than a copy of
      `scope?.kind === "BARANGAY"` written here (#122,
      CODING_STANDARDS 1.3, 1.6). A second spelling of the question is the one
      that drifts, and the drift would be a page composing §48's municipality
      dashboard for a reader every aggregate behind it answers as a barangay's.

      An actor with no scope at all — a barangay role with no barangay assigned
      yet (§56.1) — is `false` here and is refused by `mayRead` above, which is
      the right way round: absent denies rather than widens (1.4), and the page
      never reaches the composition this would have decided.
    */
    scopedToOneBarangay: isBarangayScoped(context),
  };
}
