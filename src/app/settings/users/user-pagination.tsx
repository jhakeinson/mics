import Link from "next/link";

import { Button } from "@/components/ui/button";
import type { UserListQuery } from "@/modules/users/contract";

import { userListSearch } from "./query";

/**
 * The window over §56's list, moved by link (PRD §82,
 * CODING_STANDARDS 4.7, 6.5).
 *
 * The window is the query's, so a page is an address: the previous and next
 * links carry the same filters and sort with a different offset, and the server
 * answers with the rows for it. There is no "load more" and no accumulated
 * client list, because the rows such a list discarded would be rows the caller
 * had already been handed.
 *
 * `next/link` and `Button asChild` rather than `@/components/ui/pagination`,
 * which renders a plain anchor: these are navigations within the app and want
 * the client router, and the sortable column headers above are `Link`s for the
 * same reason. Numbered pages are deliberately absent — `total` is what tells
 * an administrator the staff is manageable, and the filters above are the way to
 * a particular person.
 */
export function UserPagination({
  query,
  total,
  shown,
}: {
  query: UserListQuery;
  /** How many rows the filters matched, not how many this page holds. */
  total: number;
  shown: number;
}) {
  const first = total === 0 ? 0 : query.offset + 1;
  const last = query.offset + shown;
  const hasPrevious = query.offset > 0;
  const hasNext = last < total;

  return (
    <nav
      aria-label="Staff list pages"
      className="flex flex-wrap items-center justify-between gap-4"
    >
      <p className="text-sm text-muted-foreground" role="status">
        {total === 0
          ? "No accounts"
          : `Showing ${first}–${last} of ${total} account${total === 1 ? "" : "s"}`}
      </p>

      <div className="flex gap-2">
        {hasPrevious ? (
          <Button asChild variant="outline" size="sm">
            {/*
              Clamped at zero rather than allowed to go negative: the contract
              refuses a negative offset, and a link that 422s is not a link.
            */}
            <Link
              href={userListSearch(query, {
                offset: Math.max(query.offset - query.limit, 0),
              })}
            >
              Previous
            </Link>
          </Button>
        ) : null}
        {hasNext ? (
          <Button asChild variant="outline" size="sm">
            <Link href={userListSearch(query, { offset: last })}>Next</Link>
          </Button>
        ) : null}
      </div>
    </nav>
  );
}
