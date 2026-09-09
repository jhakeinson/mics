import {
  USER_SORT_DIRECTIONS,
  type UserListQuery,
  type UserSort,
  type UserSortDirection,
} from "@/modules/users/contract";

/**
 * The screen's state, as a query string (PRD §50.1, CODING_STANDARDS 6.5).
 *
 * Filtering, sorting and pagination live in the URL and nowhere else, which is
 * what "manual mode" means: the row set is the server's answer to the address,
 * so a filtered page can be linked, reloaded and shared, and a write followed
 * by a refresh comes back as the same view rather than as page one of
 * everything.
 *
 * Pure, and importing only the contract, so both the server-rendered links and
 * the `"use client"` filters build the same address
 * (CODING_STANDARDS 6.6, 8.1).
 */

/**
 * The parsed query with some of it replaced.
 *
 * Any change to a filter or the sort resets the offset, because it has to: page
 * three of one filter is not page three of another, and keeping the offset is
 * how a narrowed list comes back empty and looks broken. A caller that means to
 * move the window says `offset` explicitly, and then it is honoured.
 */
export function userListSearch(
  query: UserListQuery,
  overrides: Partial<UserListQuery>,
): string {
  const next: UserListQuery = {
    ...query,
    ...overrides,
    offset: overrides.offset ?? 0,
  };

  const params = new URLSearchParams();

  if (next.role !== undefined) params.set("role", next.role);
  if (next.barangayId !== undefined) params.set("barangayId", next.barangayId);
  if (next.status !== undefined) params.set("status", next.status);

  params.set("sort", next.sort);
  params.set("direction", next.direction);
  params.set("limit", String(next.limit));

  // Omitted at zero: the first page's address is the bare screen, so the link
  // in a navigation and the link a "page 1" control produces are the same URL.
  if (next.offset > 0) params.set("offset", String(next.offset));

  return `?${params.toString()}`;
}

const [ASCENDING, DESCENDING] = USER_SORT_DIRECTIONS;

/**
 * The direction clicking a column header asks for.
 *
 * A column that is not the current sort starts ascending, which is the reading
 * order of every one of §56's columns — a role, a barangay name, a status. The
 * current column flips, because that is what clicking it again means.
 */
export function nextDirection(
  query: UserListQuery,
  column: UserSort,
): UserSortDirection {
  if (query.sort !== column) {
    return ASCENDING;
  }

  return query.direction === ASCENDING ? DESCENDING : ASCENDING;
}
