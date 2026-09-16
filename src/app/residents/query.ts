import {
  RESIDENT_FILTER_FIELDS,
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
 * the `"use client"` filter controls build the same address
 * (CODING_STANDARDS 6.6, 8.1).
 *
 * **A sibling of `src/app/settings/users/query.ts` rather than a generic
 * shared with it**, and that is a decision rather than an oversight. The two
 * looked the same when both were §50.1 tables and no longer do: #78 put §51's
 * search term in this address, which silences the sort, and #79 put §52's nine
 * filters in it — neither of which §56's staff list has or wants. Unifying two
 * things the next ticket pulls further apart would buy one deduplication now
 * and pay for it in a shared abstraction with a flag for each screen. It is
 * worth revisiting if a third table appears and all three still agree.
 *
 * **§52's filters are here and column visibility is not, and the separation is
 * an acceptance criterion** (#79). This file is the address: the filters, the
 * sort and the window, which is what a shared link carries and what the server
 * answers. Which columns a reader has hidden is theirs alone and lives in
 * `./use-visible-columns.ts`, which imports nothing from here and is imported
 * by nothing here — so a link cannot carry a column choice, and a column
 * choice cannot change a row.
 */

/**
 * One parsed query as a query string, exactly as it stands.
 *
 * Kept apart from `residentListAddress` below, which resets the window, because
 * two callers want two different things and the difference is worth being in
 * the name: the page passes the query it parsed *on* to the API unchanged, and
 * the screen's controls change one thing about it.
 *
 * Every field of the contract travels: the window and the order are written
 * out, and §52's filters are walked from the contract's own list below.
 */
export function residentListParams(query: ResidentListQuery): string {
  return `?${residentListSearchParams(query).toString()}`;
}

/**
 * The same address as the parameters themselves, for a caller that has one more
 * to add (ticket 128).
 *
 * §54's export control links to a different path carrying this same query plus
 * ADR-0004's scope key, and it needs somewhere to put the key. Taking the
 * string and cutting the `?` back off it would make the leading character of
 * `residentListParams`'s answer part of this file's contract — a dependency
 * nothing states and a refactor would not notice breaking. So the object is
 * what is built and the string is derived from it, rather than the reverse.
 *
 * A fresh `URLSearchParams` each call: the caller mutates it.
 */
export function residentListSearchParams(query: ResidentListQuery): URLSearchParams {
  const params = new URLSearchParams();

  // First, because it is the state a reader is most likely to recognise in a
  // shared address — and omitted when there is none, so the unsearched
  // registry has one URL rather than one with an empty box in it (§51).
  if (query.q !== undefined) params.set("q", query.q);

  /*
    §52's filters, every one of them, written by walking the contract's own
    list rather than by nine lines that each have to be remembered (#79).

    Walked rather than enumerated because the enumeration is what goes wrong:
    a filter added to the contract and forgotten here would parse, narrow the
    query once, and then silently stop travelling the moment the reader turned
    a page — a page two that quietly held more rows than page one. The list is
    `satisfies readonly (keyof ResidentListQuery)[]`, so the two cannot drift.

    Absent when unset, so an unfiltered registry has one address rather than
    one carrying nine empty parameters.
  */
  for (const field of RESIDENT_FILTER_FIELDS) {
    const value = query[field];

    if (value !== undefined) params.set(field, value);
  }

  // Kept in the address even while a term is present, although the answer is
  // then ordered by relevance and not by these: clearing the term has to
  // restore the order the reader last chose, and it can only do that if the
  // order was still written down (#78).
  params.set("sort", query.sort);
  params.set("direction", query.direction);
  params.set("limit", String(query.limit));

  // Omitted at zero: the first page's address is the bare screen, so a link in
  // a navigation and the link a "page 1" control produces are the same URL.
  if (query.offset > 0) params.set("offset", String(query.offset));

  return params;
}

/**
 * The address one of the screen's controls asks for: the parsed query with
 * some of it replaced.
 *
 * **`Address` and not `Search`**, although it builds a URL's search string:
 * since #78, "search" in the registry means §51's *term*, and a function named
 * for one that returns the other would read as the term being set at every
 * call site that sets a sort.
 *
 * An override of `undefined` **clears** the field rather than leaving it
 * alone, which is how the Clear link drops the term — spreading an explicit
 * `undefined` over the parsed query removes it, exactly as §56's filter
 * controls clear a filter. `Partial` is what allows the key to be omitted
 * instead, and an omitted key is what "leave it alone" is spelled as.
 *
 * A change to the sort resets the offset, because it has to: page three of one
 * ordering is not page three of another, and keeping the offset is how a
 * re-sorted list comes back looking like it skipped the beginning. A search
 * term resets it for the stronger version of the same reason — page three of a
 * narrowed registry may not exist at all — and so does every one of §52's
 * filters, which is #79's "changing a filter resets the page window" and is
 * *this line* rather than nine controls each remembering to do it.
 *
 * The other half of that criterion — "moving the window keeps the filters" —
 * is `residentListParams` above, which writes every filter it was given: a
 * caller that means to move the window says `offset` explicitly, and then it
 * is honoured and everything else travels unchanged.
 */
export function residentListAddress(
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
