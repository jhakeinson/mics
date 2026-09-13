import { residentListParams } from "@/app/residents/query";
import type { RecentActivityWindow } from "@/modules/dashboard/recent-activity";
import {
  residentListQuery,
  type ResidentListQuery,
  withoutResidentFilters,
} from "@/modules/residents/list-contract";

/**
 * Where a figure on §48's dashboard takes you (PRD §48, §50, §50.1, §52;
 * ticket 116).
 *
 * **One mapping, onto the registry's existing URL contract, and no parallel
 * filter language.** A figure is a count of a set of residents, and the only
 * way for the number and the page it opens to be about the same set is for the
 * link to be written in the terms §50's list already parses: the fields of
 * `residentListQuery`, walked by `residentListParams`. A dashboard that
 * invented `?metric=totalResidents` would need the list to learn a second
 * vocabulary, and the day the two readings of "which residents" drifted apart
 * the figure and the table would disagree with nobody able to say which was
 * right.
 *
 * **Pure, and it has to be.** It reads no request, no context and no clock, so
 * the address a server-rendered figure links to is the address a test can
 * assert on directly (`tests/unit/dashboard-metric-links.test.ts`,
 * CODING_STANDARDS 8.1). It imports the contract and the registry's own address
 * writer and nothing else.
 *
 * **The municipality is not in it, and its absence is load-bearing.** The list
 * resolves its tenant from the hostname and its rows from the actor's scope
 * (§14, §22.1, §61), exactly as the aggregate behind the figure does — so a
 * link carries *which residents*, never *whose*. That is also why one link
 * serves every reader: a barangay clerk clicking the figure lands on their own
 * barangay's rows because the repository narrowed them, not because the address
 * said so.
 *
 * A function per figure, which is what ticket 116 predicted and ticket 120 is:
 * each names the §52 filters its own metric is a count of, and none takes an
 * arbitrary bag of them. `./recent-activity` is imported for its *type* only — the window
 * itself arrives from the endpoint that counted it, so nothing here reads a
 * clock and this file stays a function of its arguments.
 */

/** §50's list, which every figure here is a count of some slice of. */
const RESIDENT_LIST_PATH = "/residents";

/**
 * §48's total residents: the registry with no filter at all.
 *
 * Built from the list's own first page with every §52 filter cleared, then
 * nothing added. Cleared rather than assumed empty: `withoutResidentFilters`
 * walks the contract's own field list, so a filter §52 grows in a later ticket
 * — or one the contract ever defaults to a value — cannot start narrowing this
 * address without anybody noticing.
 *
 * **No `status` filter in particular, and that is the whole agreement between
 * this link and the count beside it.** §52's absent lifecycle filter is
 * `residentLifecycle(undefined)`, which is `residentsInCirculation()` — the
 * same fragment `countResidentsInCirculation` composes with `actorScoped`. So
 * the rows this address lists are the rows that figure counted, by construction
 * rather than by inspection. Setting `status: "ACTIVE"` here would quietly
 * break it: `ACTIVE` is one value of the column, while the count is everything
 * still in circulation.
 *
 * The window and the order come from the contract's defaults, which is what
 * makes the landing page the registry's ordinary first page: a reader who
 * clicked a number gets the list as they would have got it from a navigation.
 */
export function totalResidentsHref(): string {
  return residentListHref({});
}

/**
 * §48's new registrations: the same window the figure was counted over, as
 * §52's registration-date filter (ticket 120).
 *
 * **The window is an argument and not something computed here**, which is the
 * agreement between the number and the page. It arrives on the endpoint's own
 * payload — the two days that reached the `WHERE` — so a figure counted a
 * moment before midnight links at the window it counted rather than at the one
 * a second call to the clock would have produced
 * (`src/app/api/dashboard/payload.ts`).
 *
 * `registeredFrom`/`registeredTo` are §52's own fields over `created_at`, and
 * the repository's aggregate applies `residentDayRange` to the same two days —
 * one rule, one reading of whether the closing day is in. So this address lists
 * exactly the residents the figure counted.
 *
 * Built on the cleared first page for the reason `totalResidentsHref` is: every
 * §52 filter is dropped and then exactly the two this figure is about are set,
 * so a filter a later ticket adds to the contract cannot start narrowing this
 * address unnoticed. The lifecycle is left absent, which is
 * `residentsInCirculation()` — the same fragment the count composes.
 */
export function newRegistrationsHref(window: RecentActivityWindow): string {
  return residentListHref({
    registeredFrom: window.from,
    registeredTo: window.to,
  });
}

/**
 * §48's recently updated records: the same window, as §52's update-date filter
 * (ticket 120).
 *
 * `updatedFrom`/`updatedTo` over `updated_at`, and otherwise word for word the
 * argument above.
 *
 * **It overlaps `newRegistrationsHref` on purpose.** A resident registered and
 * then corrected inside the window is listed by both addresses, because the two
 * figures ask two questions rather than partitioning one — so the two row sets
 * are not disjoint and nothing here should try to make them so
 * (`@/modules/dashboard/repository.ts`).
 */
export function recentlyUpdatedHref(window: RecentActivityWindow): string {
  return residentListHref({
    updatedFrom: window.from,
    updatedTo: window.to,
  });
}

/**
 * §50's first page with every §52 filter cleared and the named ones set — the
 * one place a figure's address is assembled.
 *
 * Cleared first and never assumed empty, so the address carries the filters the
 * figure is about and no others; the window, the order and the term keep the
 * contract's defaults, which is what makes the landing page the registry's
 * ordinary first page.
 *
 * Private, and it takes a `Partial<ResidentListQuery>` rather than being
 * exported as a general address builder: a figure's link has to name the exact
 * filters its count applied, and a builder any caller could hand any bag of
 * filters to is the shape in which a figure and its list quietly stop agreeing.
 */
function residentListHref(filters: Partial<ResidentListQuery>): string {
  const cleared = withoutResidentFilters(residentListQuery.parse({}));

  return `${RESIDENT_LIST_PATH}${residentListParams({ ...cleared, ...filters })}`;
}
