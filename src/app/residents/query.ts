import {
  RESIDENT_SORT_DIRECTIONS,
  type ResidentListQuery,
  type ResidentSort,
  type ResidentSortDirection,
} from "@/modules/residents/list-contract";

/**
 * The registry's state, as a query string (PRD §50.1,
 * CODING_STANDARDS 6.5; #77).
 *
 * Sorting and pagination live in the URL and nowhere else, which is what
 * "manual mode" means: the row set is the server's answer to the address, so a
 * sorted page can be linked, reloaded and shared, and a registration followed
 * by a return to the list comes back as the same view rather than as page one
 * of everything.
 *
 * Pure, and importing only the contract, so the server-rendered links here and
 * #79's `"use client"` filter controls will build the same address
 * (CODING_STANDARDS 6.6, 8.1).
 *
 * **A sibling of `src/app/settings/users/query.ts` rather than a generic
 * shared with it**, and that is a decision rather than an oversight. The two
 * are the same shape today because both screens are §50.1 tables, and they are
 * about to stop being: #78 puts a search term in this address, which silences
 * the sort, and #79 puts §52's filters in it — none of which §56's staff list
 * has or wants. Unifying two things the next two tickets pull apart would buy
 * one deduplication now and pay for it in a shared abstraction with a flag for
 * each screen. It is worth revisiting if a third table appears and all three
 * still agree.
 */

/**
 * One parsed query as a query string, exactly as it stands.
 *
 * Kept apart from `residentListSearch` below, which resets the window, because
 * two callers want two different things and the difference is worth being in
 * the name: the page passes the query it parsed *on* to the API unchanged, and
 * the screen's controls change one thing about it.
 *
 * Every field of the contract is written out, so a field added there — #78's
 * search term, #79's filters — is a missing line here rather than a parameter
 * that silently stops travelling.
 */
export function residentListParams(query: ResidentListQuery): string {
  const params = new URLSearchParams();

  params.set("sort", query.sort);
  params.set("direction", query.direction);
  params.set("limit", String(query.limit));

  // Omitted at zero: the first page's address is the bare screen, so a link in
  // a navigation and the link a "page 1" control produces are the same URL.
  if (query.offset > 0) params.set("offset", String(query.offset));

  return `?${params.toString()}`;
}

/**
 * The address one of the screen's controls asks for: the parsed query with
 * some of it replaced.
 *
 * A change to the sort resets the offset, because it has to: page three of one
 * ordering is not page three of another, and keeping the offset is how a
 * re-sorted list comes back looking like it skipped the beginning. A caller
 * that means to move the window says `offset` explicitly, and then it is
 * honoured. #79's filters reset it for the stronger version of the same
 * reason — page three of a narrowed list may not exist at all.
 */
export function residentListSearch(
  query: ResidentListQuery,
  overrides: Partial<ResidentListQuery>,
): string {
  return residentListParams({
    ...query,
    ...overrides,
    offset: overrides.offset ?? 0,
  });
}

const [ASCENDING, DESCENDING] = RESIDENT_SORT_DIRECTIONS;

/**
 * The direction clicking a column header asks for.
 *
 * A column that is not the current sort starts ascending, which is the reading
 * order a person expects of every one of §50's columns: surnames from A, dates
 * of birth from the oldest, ages from the youngest — the last of those being
 * ascending in the derived value rather than in the column behind it, which is
 * the repository's business and not this file's.
 *
 * The current column flips, because that is what clicking it again means.
 */
export function nextDirection(
  query: ResidentListQuery,
  column: ResidentSort,
): ResidentSortDirection {
  if (query.sort !== column) {
    return ASCENDING;
  }

  return query.direction === ASCENDING ? DESCENDING : ASCENDING;
}
