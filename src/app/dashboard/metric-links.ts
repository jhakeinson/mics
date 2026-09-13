import { residentListParams } from "@/app/residents/query";
import type { AgeGroup } from "@/modules/residents/classification";
import {
  residentListQuery,
  withoutResidentFilters,
} from "@/modules/residents/list-contract";

/**
 * Where a figure on §48's dashboard takes you (PRD §40, §48, §50, §50.1, §52;
 * tickets 116, 117).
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
 * One function per figure, each naming the filters that figure is a count
 * under. §48's remaining metrics arrive with their own tickets and their own
 * filters, and each is a function here beside these two — an address builder
 * taking an arbitrary bag of filters would be generality no caller has, and the
 * wrong shape to guess at before the figures exist to shape it.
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

/**
 * §48's age-group figures: the registry filtered to one of §40's three groups
 * (§52, #117).
 *
 * **`ageGroup` and nothing else**, which is the whole agreement between each
 * figure and the page it opens. The count is `residentsInCirculation()` under
 * the caller's scope, narrowed by the dates of birth
 * `birthDateRangeForAgeGroup` puts in that group; §52's `ageGroup` filter is
 * that same range over that same fragment
 * (`residentAgeGroupFilter` in `@/modules/residents/repository`). So the list's
 * total is the figure, including for a resident whose birthday is today — both
 * sides ask one function against one municipality's thresholds.
 *
 * The *value* travels and the range does not, deliberately: an address carrying
 * two dates would be a second, frozen copy of §40's arithmetic that stopped
 * meaning "the senior citizens" the moment a threshold moved or the day turned
 * over (`list-contract.ts` argues it where the filter is declared). A reader who
 * shares this link next year shares the group, not last year's boundary.
 *
 * Built on the same cleared query as the total's, so a filter §52 grows cannot
 * start narrowing it unnoticed, and the window and the order are the contract's
 * defaults — a reader who clicked a number gets the registry's ordinary first
 * page of that group.
 */
export function ageGroupHref(ageGroup: AgeGroup): string {
  const unfiltered = withoutResidentFilters(residentListQuery.parse({}));

  return `${RESIDENT_LIST_PATH}${residentListParams({ ...unfiltered, ageGroup })}`;
}
