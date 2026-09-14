import type { DashboardCountPayload } from "@/app/api/dashboard/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { totalResidentsHref } from "./metric-links";
import { WidgetFigure } from "./widget-frame";

/**
 * §48's total-residents figure (PRD §48, §50, §85; ADR-0001, ADR-0004;
 * ticket 116).
 *
 * The heading and the sentence under it, declared beside the component that
 * fills the card so the page composing the slot and the widget filling it name
 * the same figure. They are rendered once, by `DashboardWidget`, outside both
 * boundaries.
 */
export const TOTAL_RESIDENTS_TITLE = "Total residents";

export const TOTAL_RESIDENTS_DESCRIPTION =
  "Everyone on the register, excluding merged and archived records.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const TOTAL_RESIDENTS_PROBE = "total-residents";

/**
 * The first widget: how many residents this reader's scope holds, linked at the
 * list showing exactly those records.
 *
 * **It queries nothing of its own.** It reads `/api/dashboard/total-residents`
 * as the signed-in user, so the §21.3 permission, the §22.1 scope and the §33
 * gate governing that endpoint govern this widget too, and there is no
 * privileged internal path beside the handler (ADR-0001's amendment). The
 * figure is therefore the *caller's* figure: a barangay clerk's card shows
 * their barangay's count because the repository's predicate said so, and not
 * because anything here asked for one scope over another.
 *
 * **It renders the card's contents and not the card.** The frame is
 * `DashboardWidget`'s, which is what makes the loading, resolved and failed
 * states one card with one heading rather than three that have to be kept in
 * step.
 *
 * **The read is cached, which is what makes nine widgets nine cache entries
 * rather than nine queries per page load** (ADR-0004). The key is the URL with
 * the verified `scopeKey` on it — the tenant, the actor's role, their
 * permissions and their scope — so two readers with different scopes cannot be
 * served each other's number, and the handler recomputes the key and refuses
 * anything else. The entry is tagged `dashboard`, which every resident write
 * names (ticket 113), so a registration, an edit, an archive, a restore or a
 * merge is reflected by the next read.
 *
 * **`force-cache` here where `/reports` and `/duplicates` use `no-store`, and
 * the difference is worth naming.** Those two chose `no-store` because
 * ADR-0004's key does not cover the capability's state, so an entry written
 * while a flag was on could outlive the write that turned it off. That is still
 * true of this entry, and what bounds it is that the only caller is a page
 * which evaluates `dashboard` before it fetches and answers 404 when the
 * rollout has been withdrawn (`./access.ts`) — so a stale entry is unreachable
 * rather than merely unlikely. It is prose and not a type, which is the cost:
 * a second server component reading `/api/dashboard/*` without gating first
 * would spend it. What is bought is a figure that does not re-query on every
 * render and does not go stale after a save, which is exactly what a tagged
 * entry and ticket 113's invalidation are for.
 *
 * **Both branches of the result are rendered**, because `ApiResult` gives the
 * caller no way to skip one. A refusal — 403 for a reader who does not hold
 * `org:report:read`, 404 for a rollout that was withdrawn mid-render — shows in
 * this card while every sibling widget renders its own figure (§63, §85).
 */
export async function TotalResidentsWidget() {
  const result = await serverApiFetch<DashboardCountPayload>(
    "/api/dashboard/total-residents",
    { tags: ["dashboard"] },
  );

  return result.ok ? (
    <WidgetFigure
      value={result.data.total}
      // Computed by a pure module out of §50's own contract, so the rows this
      // opens are the rows the number counted (`./metric-links.ts`).
      href={totalResidentsHref()}
      label="View these residents"
    />
  ) : (
    <ApiErrorAlert error={result.error} />
  );
}
