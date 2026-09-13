import type { DashboardCountPayload } from "@/app/api/dashboard/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { archivedResidentsHref } from "./metric-links";
import { WidgetFigure } from "./widget-frame";

/**
 * §48's archived-records figure (PRD §47, §48, §52, §85; ADR-0001, ADR-0004;
 * ticket 121).
 *
 * The heading and the sentence under it, declared beside the component that
 * fills the card so the page composing the slot and the widget filling it name
 * the same figure. They are rendered once, by `DashboardWidget`, outside both
 * boundaries.
 */
export const ARCHIVED_RESIDENTS_TITLE = "Archived records";

/**
 * "Withdrawn" rather than "deleted", because §47's archive is reversible and
 * the sentence should not suggest otherwise — a reader deciding whether to open
 * this list is deciding whether something is recoverable.
 */
export const ARCHIVED_RESIDENTS_DESCRIPTION =
  "Records withdrawn from the register, which a restore brings back.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const ARCHIVED_RESIDENTS_PROBE = "archived-residents";

/**
 * How many records this reader's scope has archived, linked at the list
 * filtered to exactly those records.
 *
 * **It carries no flag**, which is the half of ticket 121's gating decision
 * visible here as an absence: every tenant archives, so there is no rollout for
 * a switch to be about. The dashboard's own capability is what decides whether
 * this card exists, and the page asked it before this component was reached
 * (`./access.ts`).
 *
 * Everything else is `./total-residents.tsx`'s and is not restated: it queries
 * nothing of its own and reads its endpoint as the signed-in user (ADR-0001's
 * amendment), it renders the card's contents and not the card, the read is
 * cached and tagged `dashboard` so an archive or a restore is reflected by the
 * next one (ticket 113, ADR-0004), and both branches of the result are rendered
 * so a refusal shows in this card while every sibling renders its figure (§63,
 * §85).
 */
export async function ArchivedResidentsWidget() {
  const result = await serverApiFetch<DashboardCountPayload>(
    "/api/dashboard/archived-residents",
    { tags: ["dashboard"] },
  );

  return result.ok ? (
    <WidgetFigure
      value={result.data.total}
      // §52's `ARCHIVED` filter, which is the same predicate the count was
      // taken under (`./metric-links.ts`).
      href={archivedResidentsHref()}
      label="View archived records"
    />
  ) : (
    <ApiErrorAlert error={result.error} />
  );
}
