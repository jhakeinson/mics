import Link from "next/link";

import { TableHead } from "@/components/ui/table";
import type { ReportKey } from "@/modules/reports/contract";
import type { ReportQuery, ReportSort } from "@/modules/reports/query-contract";

import { nextReportDirection, reportAddress } from "./query";

/**
 * One column header of a §53 report: a link to the same report sorted by that
 * column (PRD §50.1, §53; CODING_STANDARDS 6.5; tickets 127 and 129).
 *
 * **A link that replaces one field of the address, which is the whole of
 * §50.1's manual mode**: no client state, no `onClick`, nothing to hydrate, and
 * a header that can be middle-clicked and shared. That is the pattern ticket 127
 * established on the residents-by-barangay table, extracted here in ticket 129
 * because five more reports render exactly it and five copies of a sort link
 * are five places for the ordering and the address to drift apart.
 *
 * **The address is built from the report's declared `key`** rather than written
 * out at the call site, on the formula the contract types `path` with —
 * `` `/reports/${K}` ``. So a report's sort links and the index cannot disagree
 * about where it lives, and a report filed under the wrong folder does not
 * compile. `key` and not `path` because `path` is nullable by design and a
 * nullable value in a template literal renders the string "null".
 *
 * The arrow is rendered only on the column actually in effect, so the header
 * says what the rows are in rather than offering two directions at once.
 * `aria-sort` carries the same fact to a screen reader, which is the half a
 * glyph cannot.
 *
 * The narrow contract files and never `@/modules/reports`, which re-exports the
 * repository and the database with it (CODING_STANDARDS 6.6).
 */
export function ReportColumnHead({
  report,
  query,
  column,
  label,
  className,
  ordered,
}: {
  readonly report: ReportKey;
  readonly query: ReportQuery;
  readonly column: ReportSort;
  readonly label: string;
  readonly className?: string;
  /**
   * Whether the address actually asked for an ordering (ticket 129).
   *
   * `false` is the bare address of a report whose resting order is its domain's
   * declared one, and it means *no column is in effect* — so no arrow is drawn
   * and `aria-sort` is `none` on every header, rather than a glyph claiming the
   * rows are in an order they are not. The links are still built from `query`,
   * which is the parse's defaults, so clicking a header asks for something
   * explicit and the report becomes ordered from then on.
   */
  readonly ordered?: boolean;
}) {
  const active = (ordered ?? true) && query.sort === column;
  const direction = nextReportDirection(query, column);

  return (
    <TableHead
      className={className}
      aria-sort={
        active ? (query.direction === "asc" ? "ascending" : "descending") : "none"
      }
    >
      <Link
        href={`/reports/${report}${reportAddress(query, { sort: column, direction })}`}
        className="underline-offset-4 hover:underline"
      >
        {label}
        {active ? (query.direction === "asc" ? " ↑" : " ↓") : null}
      </Link>
    </TableHead>
  );
}
