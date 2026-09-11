import Link from "next/link";

import { Button } from "@/components/ui/button";
import type { ResidentListQuery } from "@/modules/residents/list-contract";

import { residentListAddress } from "./query";

/**
 * The window over §50's registry, moved by link (PRD §50.1, §82,
 * CODING_STANDARDS 4.7, 6.5).
 *
 * The window is the query's, so a page is an address: the previous and next
 * links carry the same sort with a different offset, and the server answers
 * with the rows for it. There is no "load more" and no accumulated client
 * list — rows such a list discarded would be rows the browser had already been
 * handed, which is exactly what §50.1 rules out.
 *
 * `next/link` and `Button asChild` rather than `@/components/ui/pagination`,
 * which renders a plain anchor: these are navigations within the app and want
 * the client router, and the sortable column headers above are `Link`s for the
 * same reason. Numbered pages are deliberately absent — a municipality of
 * hundreds of thousands of residents has thousands of them — and the count is
 * what says how large the registry is. §51's search above is the way to a
 * particular person, and #79's filters are the way to a few.
 */
export function ResidentPagination({
  query,
  total,
  shown,
}: {
  /**
   * The query, carrying **the window the answer used** rather than the one the
   * address asked for — §82's ceiling is re-applied in the repository, so the
   * two can differ and it is the served page that has to be described.
   */
  query: ResidentListQuery;
  /** How many rows the query matched, not how many this page holds. */
  total: number;
  shown: number;
}) {
  const first = query.offset + 1;
  const last = query.offset + shown;
  const hasPrevious = query.offset > 0;
  const hasNext = last < total;

  return (
    <nav
      aria-label="Registry pages"
      className="flex flex-wrap items-center justify-between gap-4"
    >
      <p className="text-sm text-muted-foreground" role="status">
        {/*
          The range is only spoken when this page has rows in it. A window past
          the end of the registry has none — an old link or a hand-edited
          offset — and a range computed from an empty page reads backwards
          ("21–20 of 137"), which is the screen telling a person something that
          is not true about a page nobody was served.
        */}
        {total === 0
          ? "No residents"
          : shown === 0
            ? `No residents on this page, of ${total}`
            : `Showing ${first}–${last} of ${total} resident${total === 1 ? "" : "s"}`}
      </p>

      <div className="flex gap-2">
        {hasPrevious ? (
          <Button asChild variant="outline" size="sm">
            {/*
              Clamped at zero rather than allowed to go negative. The contract
              would fall back to the first page anyway, but a link whose
              address does not mean what it says is a link that lies about
              where it goes.
            */}
            <Link
              href={residentListAddress(query, {
                offset: Math.max(query.offset - query.limit, 0),
              })}
            >
              Previous
            </Link>
          </Button>
        ) : null}
        {hasNext ? (
          <Button asChild variant="outline" size="sm">
            <Link href={residentListAddress(query, { offset: last })}>Next</Link>
          </Button>
        ) : null}
      </div>
    </nav>
  );
}
