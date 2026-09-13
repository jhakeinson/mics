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
 * A function per figure, and each names the §52 filters that figure is a count
 * under. §48's remaining metrics arrive with their own tickets and their own
 * filters, and each is a function here beside these. An address builder taking
 * an arbitrary bag of filters would be generality no caller has asked for, and
 * it would put the decision "which filters does this number mean" at the call
 * site — which is the one place it must not be, because that is where it drifts
 * from the aggregate.
 */

/** §50's list, which every figure here is a count of some slice of. */
const RESIDENT_LIST_PATH = "/residents";

/**
 * The registry's own first page with every §52 filter cleared — what each
 * figure's address is built *from*, before it adds the filters that figure is a
 * count under.
 *
 * Cleared rather than assumed empty: `withoutResidentFilters` walks the
 * contract's own field list, so a filter §52 grows in a later ticket — or one
 * the contract ever defaults to a value — cannot start narrowing these
 * addresses without anybody noticing.
 *
 * Private, and it has to stay private: exported, it would be the arbitrary
 * address builder the module docstring above argues against.
 */
function unfilteredResidentList() {
  return withoutResidentFilters(residentListQuery.parse({}));
}

/**
 * §48's total residents: the registry with no filter at all.
 *
 * The unfiltered list, and nothing added.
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
  return `${RESIDENT_LIST_PATH}${residentListParams(unfilteredResidentList())}`;
}

/**
 * §48's population of one barangay: the registry filtered to it, and to
 * nothing else (§52, #118).
 *
 * Built from the same cleared query the figure above is, then narrowed by the
 * one filter this entry is a count under — rather than by spreading over a
 * parsed query that might already carry another. So the rows this opens are the
 * rows the bar measured, and the list's total is the entry's figure.
 *
 * **`barangayId` is §52's own field, and this adds no vocabulary to it.** The
 * list already parses it, already validates it as a uuid, and already decides
 * what an actor whose scope names one barangay does with an address naming
 * another (`residentBarangayFilter` — their own barangay's rows, not a blank
 * page). So a barangay reader following their own entry's link lands on their
 * own residents by two routes at once, and neither of them is this address.
 *
 * The id is not validated here and does not need to be: it is the aggregate's
 * own output, read from `barangays` under the caller's scope, and the list
 * parses whatever arrives with `z.uuid().optional().catch(undefined)` anyway.
 * Nothing a *caller* supplied reaches this function.
 */
export function barangayResidentsHref(barangayId: string): string {
  return `${RESIDENT_LIST_PATH}${residentListParams({
    ...unfilteredResidentList(),
    barangayId,
  })}`;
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
