import { residentListParams } from "@/app/residents/query";
import {
  residentListQuery,
  withoutResidentFilters,
  type ResidentListQuery,
  type ResidentListStatus,
} from "@/modules/residents/list-contract";

/**
 * Where a figure on §48's dashboard takes you (PRD §44, §47, §48, §50, §50.1,
 * §52; tickets 116 and 121).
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
 * **One function per figure, named after the figure.** §48's other metrics
 * arrive with their own tickets and their own filters, and each is a function
 * here beside these — an address builder taking an arbitrary bag of filters
 * would be generality no caller has asked for, and #116 removed one that had
 * exactly one caller passing nothing. What the three share is
 * `unfilteredResidentList` below, which is a *base* rather than a parameterised
 * builder: the filter each figure applies is spelled in its own function, where
 * a reader comparing it to the aggregate behind the figure can see both.
 *
 * **Not every figure links at §50's list**, and `potentialDuplicatesHref` is
 * where that stops being true (#121). A duplicate candidate is a pair, and the
 * registry has no address for one; the destination is §44's own queue, and the
 * argument above still governs — the link is written in the vocabulary that
 * screen parses, which for a queue with no filters is the bare path.
 */

/** §50's list, which most figures here are a count of some slice of. */
const RESIDENT_LIST_PATH = "/residents";

/** §44's review queue, which the one figure that is not counts the whole of. */
const DUPLICATE_QUEUE_PATH = "/duplicates";

/**
 * §52's archived state, checked against the contract's own closed set — see
 * `archivedResidentsHref`.
 *
 * `satisfies` and not a bare string: `ResidentListStatus` is what §50's list
 * parses, so a state dropped from that set is a type error here rather than a
 * link that quietly stops filtering and opens the whole registry.
 */
const ARCHIVED_STATUS = "ARCHIVED" satisfies ResidentListStatus;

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
  return `${RESIDENT_LIST_PATH}${residentListParams(unfilteredResidentList())}`;
}

/**
 * §48's archived records: the registry filtered to §47's withdrawn ones (#121).
 *
 * **The one deliberate lifecycle filter the list supports**, and the value is
 * held to the contract's closed set rather than merely spelled:
 * `ARCHIVED_STATUS` above is `satisfies ResidentListStatus`, so a state §52
 * stops offering is a compile error here instead of an address whose filter the
 * list silently drops — which would leave this figure linking at the whole
 * registry.
 *
 * Every *other* filter is cleared first, for the reason above — so what this
 * opens is the whole archive this reader can reach, at the ordinary first page,
 * and a filter §52 grows later cannot start narrowing it unnoticed.
 *
 * The agreement with the figure beside it is the same construction the total's
 * is, one arm along: §52's `ARCHIVED` filter is `residentLifecycle("ARCHIVED")`,
 * which *is* `residentsArchived()` — the fragment `countArchivedResidents`
 * composes with `actorScoped`. In particular neither side excludes the
 * soft-deleted, because §47's archived record *is* the soft-deleted one; a link
 * that had tried to be careful about `deleted_at` would open a page that can
 * never hold a row.
 */
export function archivedResidentsHref(): string {
  return `${RESIDENT_LIST_PATH}${residentListParams({
    ...unfilteredResidentList(),
    status: ARCHIVED_STATUS,
  })}`;
}

/**
 * §48's potential duplicates: §44's review queue (#121).
 *
 * **A path and no query string, which is this file's argument reaching its
 * limit rather than an exception to it.** The rule is that a figure links in
 * the vocabulary its destination already parses, so the number and the page
 * cannot disagree about *which* records. §44's queue has no filter vocabulary
 * to write in — `duplicateQueueQuery` is a window and nothing else, because the
 * queue *is* the filter — so "the pairs still awaiting a decision" is the whole
 * of what that address means, and the figure counts exactly it
 * (`countPendingDuplicateCandidates`). There is nothing left for a parameter to
 * say.
 *
 * The window in particular is deliberately not written: the contract's every
 * field carries its own fallback, so the bare path *is* the first page, and
 * spelling `?limit=20` would make a figure's link differ in text from the same
 * page reached by a navigation while meaning the same thing.
 *
 * Not §50's list, and that is the distinction worth naming: a duplicate
 * candidate is a pair, and the registry has no address for one. A figure that
 * linked at the residents table would land a reader on rows they would then
 * have to match up by eye — which is the work §44's queue exists to have
 * already done.
 */
export function potentialDuplicatesHref(): string {
  return DUPLICATE_QUEUE_PATH;
}

/**
 * §50's first page with every §52 filter cleared — the base each address above
 * narrows from.
 *
 * Cleared rather than assumed empty, and walked from the contract's own field
 * list (`withoutResidentFilters`), so a filter §52 grows in a later ticket — or
 * one the contract ever defaults to a value — cannot start narrowing any of
 * these addresses without anybody noticing.
 */
function unfilteredResidentList(): ResidentListQuery {
  return withoutResidentFilters(residentListQuery.parse({}));
}
