import type { DashboardCountPayload } from "@/app/api/dashboard/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { WidgetFigure } from "./widget-frame";

/**
 * §48's coverage figure (PRD §47, §48, §55, §85; ADR-0001, ADR-0004; ticket 118).
 *
 * The heading and the sentence under it, declared beside the component that
 * fills the card so the page composing the slot and the widget filling it name
 * the same figure — `./total-residents.tsx` is the shape, and this is the
 * second of them.
 */
export const ACTIVE_BARANGAYS_TITLE = "Active barangays";

export const ACTIVE_BARANGAYS_DESCRIPTION =
  "The units still accepting records. A deactivated barangay is not counted.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const ACTIVE_BARANGAYS_PROBE = "active-barangays";

/**
 * How much of the municipality is covered: the barangays that are active.
 *
 * **An inactive barangay is not coverage**, and §47 is why the distinction has
 * to be made at all — a deactivated unit keeps its row and its residents, so a
 * roster count and a coverage count are different numbers on any municipality
 * that has ever merged two barangays. The status test is the repository's, in
 * SQL, against the column's own enum (`@/modules/dashboard`).
 *
 * The card says *deactivated* rather than naming why. §55's status is what this
 * reads, and the two are not the same thing: merging a unit deactivates it, but
 * renaming one edits `barangays.name` and leaves it accepting records — so copy
 * promising that "a barangay that was merged or renamed is not counted" would
 * be wrong about the second half on every municipality that has renamed one.
 *
 * **It queries nothing of its own**, for `TotalResidentsWidget`'s reason: it
 * reads `/api/dashboard/active-barangays` as the signed-in user, so the §21.3
 * permission, the §22.1 scope and the §33 gate governing that endpoint govern
 * this card too, and there is no privileged path beside the handler
 * (ADR-0001's amendment). The figure is the *caller's*: a barangay clerk's card
 * covers their own unit because `actorScopedBarangays` said so, and not because
 * anything here asked for a scope.
 *
 * **The number opens nothing, deliberately.** Every other figure on this
 * dashboard links at the records it counted; this one counts barangays, and the
 * roster listing them is behind `org:barangay:read` — which §21.3 gives to
 * neither of the employee roles that hold the `org:report:read` this page
 * requires. A link at a page its own reader would be refused is a worse answer
 * than no link, so `WidgetFigure` renders the figure as text.
 *
 * Cached and tagged `dashboard`, as every widget's read is (ADR-0004, ticket 113):
 * the key carries the verified scope key, so two readers cannot be served each
 * other's coverage, and a barangay deactivated through §55's status route
 * revalidates the tenant's entries.
 */
export async function ActiveBarangaysWidget() {
  const result = await serverApiFetch<DashboardCountPayload>(
    "/api/dashboard/active-barangays",
    { tags: ["dashboard"] },
  );

  return result.ok ? (
    <WidgetFigure value={result.data.total} label="accepting new records" />
  ) : (
    <ApiErrorAlert error={result.error} />
  );
}
