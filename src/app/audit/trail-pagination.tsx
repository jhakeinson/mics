import Link from "next/link";

import { Button } from "@/components/ui/button";
import type { AuditTrailQuery } from "@/modules/audit/list-contract";

import { auditTrailParams } from "./query";

/**
 * The window over §46's trail, moved by link (PRD §82,
 * CODING_STANDARDS 4.7, 6.5; ticket 106).
 *
 * The window is the query's, so a page is an address: the previous and next
 * links carry a different offset and the server answers with the entries for
 * it. There is no "load more" and no accumulated client list — a municipality's
 * whole trail rendered into one page is what this ticket asks not to happen,
 * and the trail is the one table in the application that only ever grows.
 *
 * `next/link` and `Button asChild` rather than `@/components/ui/pagination`,
 * which renders a plain anchor: these are navigations within the app and want
 * the client router. Numbered pages are deliberately absent — the trail is read
 * newest first and by narrowing (ticket 107), not by guessing which page of
 * eleven thousand a Tuesday in March is on.
 *
 * Deliberately not shared with `src/app/duplicates/queue-pagination.tsx`,
 * which that file's own comment argues: two screens that agree only on a
 * window would buy one deduplication and pay for it in a flag per screen. What
 * *is* shared is what a reader sees of an entry (`@/components/audit`).
 */
export function AuditTrailPagination({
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
  query: AuditTrailQuery;
  /**
   * How many entries this reader's scope reaches, not how many this page
   * holds. Always at least one: the screen omits this nav entirely when the
   * trail is empty.
   */
  total: number;
  shown: number;
  /**
   * What this nav is called, for a reader who reaches it by landmark — a
   * parameter because ticket 108's platform trail is a different trail, and one
   * label for both would announce the second as the first.
   */
  label: string;
  /** The path the window is applied to, for the same reason. */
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
          The range is only spoken when this page has entries on it. A window
          past the end has none — an old link, or a trail that has since been
          narrowed — and a range computed from an empty page reads backwards,
          which is the screen saying something untrue about a page nobody was
          served.
        */}
        {shown === 0
          ? `Nothing on this page, of ${total} recorded`
          : `Showing ${first}–${last} of ${total} entr${total === 1 ? "y" : "ies"}`}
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
              href={`${href}${auditTrailParams({
                ...query,
                offset: Math.max(query.offset - query.limit, 0),
              })}`}
            >
              Newer
            </Link>
          </Button>
        ) : null}
        {hasNext ? (
          <Button asChild variant="outline" size="sm">
            <Link href={`${href}${auditTrailParams({ ...query, offset: last })}`}>Older</Link>
          </Button>
        ) : null}
      </div>
    </nav>
  );
}
