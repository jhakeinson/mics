import { residentListParams } from "@/app/residents/query";
import {
  residentListQuery,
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
 * One function, because there is one figure. §48's other metrics arrive with
 * their own tickets and their own filters, and each will be a function here
 * beside this one — an address builder taking an arbitrary bag of filters would
 * be generality this ticket has no caller for, and the wrong shape to guess at
 * before a second figure exists to shape it.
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
  const unfiltered = withoutResidentFilters(residentListQuery.parse({}));

  return `${RESIDENT_LIST_PATH}${residentListParams(unfiltered)}`;
}
