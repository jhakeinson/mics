import Link from "next/link";

import { Button } from "@/components/ui/button";
import type { DuplicateQueueQuery } from "@/modules/duplicates/review-contract";

import { duplicateQueueParams } from "./query";

/**
 * The window over §44's queue, moved by link (PRD §82,
 * CODING_STANDARDS 4.7, 6.5; #95).
 *
 * The window is the query's, so a page is an address: the previous and next
 * links carry a different offset and the server answers with the candidates for
 * it. There is no "load more" and no accumulated client list — a queue of a
 * municipality's whole backlog rendered into one page is what this ticket asks
 * not to happen, and it would hand the browser pairs the reviewer never looked
 * at.
 *
 * `next/link` and `Button asChild` rather than `@/components/ui/pagination`,
 * which renders a plain anchor: these are navigations within the app and want
 * the client router. Numbered pages are deliberately absent — the count is what
 * says how much work is left, and the order means the first page is always the
 * page worth doing.
 */
export function DuplicateQueuePagination({
  query,
  total,
  shown,
  label,
  href,
}: {
  /**
   * The query, carrying **the window the answer used** rather than the one the
   * address asked for — §82's ceiling is re-applied in the repository, so the
   * two can differ and it is the served page that has to be described.
   */
  query: DuplicateQueueQuery;
  /**
   * How many pending candidates this reader's scope reaches, not how many this
   * page holds. Always at least one: the screen omits this nav entirely when
   * there is no backlog.
   */
  total: number;
  shown: number;
  /**
   * What this nav is called, for a reader who reaches it by landmark.
   *
   * A parameter because two screens use it (#96): §44's queue and §53's
   * outstanding merges are different backlogs, and one label for both would
   * announce the second as the first to somebody navigating by region.
   */
  label: string;
  /**
   * The path the window is applied to.
   *
   * `duplicateQueueParams` builds the query string and the two screens have
   * different paths, so the path is the caller's — a relative `?offset=…` would
   * resolve against whichever page is being rendered, which happens to be
   * right and is right by accident.
   */
  href: string;
}) {
  const first = query.offset + 1;
  const last = query.offset + shown;
  const hasPrevious = query.offset > 0;
  const hasNext = last < total;

  return (
    <nav aria-label={label} className="flex flex-wrap items-center justify-between gap-4">
      <p className="text-sm text-muted-foreground" role="status">
        {/*
          The range is only spoken when this page has candidates on it. A window
          past the end of the queue has none — an old link, or a colleague
          having cleared the backlog since — and a range computed from an empty
          page reads backwards, which is the screen saying something untrue
          about a page nobody was served.

          There is no branch for an empty backlog, because the screen renders no
          nav at all then: the page says the queue is clear once, in the place a
          reader is looking (`./page.tsx`).
        */}
        {shown === 0
          ? `Nothing on this page, of ${total} waiting for review`
          : `Showing ${first}–${last} of ${total} candidate${total === 1 ? "" : "s"}`}
      </p>

      <div className="flex gap-2">
        {hasPrevious ? (
          <Button asChild variant="outline" size="sm">
            {/*
              Clamped at zero rather than allowed to go negative. The contract
              would fall back to the first page anyway, but a link whose address
              does not mean what it says is a link that lies about where it goes.
            */}
            <Link
              href={`${href}${duplicateQueueParams({
                ...query,
                offset: Math.max(query.offset - query.limit, 0),
              })}`}
            >
              Previous
            </Link>
          </Button>
        ) : null}
        {hasNext ? (
          <Button asChild variant="outline" size="sm">
            <Link href={`${href}${duplicateQueueParams({ ...query, offset: last })}`}>
              Next
            </Link>
          </Button>
        ) : null}
      </div>
    </nav>
  );
}
