import Link from "next/link";

import type { ReportBarangayEntry } from "@/app/api/reports/payload";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { barangayResidentsHref } from "@/app/dashboard/metric-links";
import { REPORTS } from "@/modules/reports/contract";
import type { ReportQuery, ReportSort } from "@/modules/reports/query-contract";

import { nextReportDirection, reportAddress } from "../query";

/**
 * The same grouping §48's own widgets use over this same aggregate
 * (`src/app/dashboard/barangay-population.tsx`, `widget-frame.tsx`).
 *
 * The report's claim is that its figures *equal* the dashboard's, and a reader
 * checking that reads the two side by side — so `10,000` on one screen and
 * `10000` on the other is the claim looking false at §82's scale over nothing
 * but a separator. Built once at module scope rather than per cell, which is
 * where the cost of `Intl` actually is.
 */
const FIGURE = new Intl.NumberFormat();

/**
 * This report's own declaration, for the address its column headers link to.
 *
 * The address is built from the declared `key` rather than written out here,
 * which is the same formula the contract types `path` with — `` `/reports/${K}` ``.
 * So the sort links and the index cannot disagree about where this report
 * lives: a literal here would go on 404ing silently through every sort click
 * if the report were ever re-keyed, which is the one thing that type exists to
 * prevent.
 *
 * `key` and not `path` because `path` is nullable by design — the contract
 * spells an unbuilt report's address `null` — and a nullable value in a
 * template literal renders the string "null" rather than failing to compile.
 */
const REPORT = REPORTS["residents-by-barangay"];

/**
 * §53's residents-by-barangay report, as a table (PRD §50, §50.1, §52, §53;
 * tickets 118 and 127).
 *
 * **It renders what it was given and narrows nothing.** The rows are the
 * endpoint's answer under the caller's resolved scope, already in the order
 * the address asked for — there is no sorting, no slicing and no filtering
 * here, which is what keeps the report and the endpoint from having two
 * opinions about it (§50.1, CODING_STANDARDS 4.7, 6.5).
 *
 * **Every barangay is a row, including the ones at zero**, because the
 * aggregate lists them and this does nothing to filter them back out. The unit
 * that has registered nobody is the one a consolidator is looking for, and its
 * link opens the empty list that proves it.
 *
 * **Each row links to the residents behind its figure**, through §48's own
 * `barangayResidentsHref` rather than a second address written here: the
 * figure and the list its link opens are the same predicate reached from two
 * places, and `tests/integration/dashboard-barangays.test.ts` already pins
 * that equality for the widget. Links and not click handlers, so a row can be
 * middle-clicked, copied and shared (CODING_STANDARDS 6.5).
 *
 * **The column headers are links that replace one field of the address**, which
 * is the whole of §50.1's manual mode: no client state, no `onClick`, nothing
 * to hydrate. That is the pattern a later report copies for its own columns.
 *
 * The narrow contract files and never `@/modules/reports`, which re-exports
 * the repository and the database with it (CODING_STANDARDS 6.6).
 */
export function BarangayPopulationTable({
  entries,
  query,
}: {
  readonly entries: readonly ReportBarangayEntry[];
  readonly query: ReportQuery;
}) {
  const total = entries.reduce((running, entry) => running + entry.total, 0);

  return (
    <Table>
      <TableCaption>
        {/*
          Said out loud, because it is the one thing about this report a reader
          cannot check from the rows: a barangay with nobody in it looks
          identical to a barangay this reader cannot see, and only one of those
          is what is happening.
        */}
        Every barangay you can reach, including those that have registered
        nobody. Archived and merged records are not counted.
      </TableCaption>
      <TableHeader>
        <TableRow>
          <ColumnHead query={query} column="name" label="Barangay" />
          <ColumnHead
            query={query}
            column="total"
            label="Residents"
            className="text-right"
          />
        </TableRow>
      </TableHeader>
      <TableBody>
        {entries.map((entry) => (
          <TableRow key={entry.barangayId}>
            <TableCell>
              <Link
                href={barangayResidentsHref(entry.barangayId)}
                className="underline-offset-4 hover:underline"
              >
                {entry.name}
              </Link>
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {FIGURE.format(entry.total)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
      <TableFooter>
        {/*
          The rows' own sum, computed here rather than asked of a second
          endpoint. It is what §48's total-residents figure answers for the
          same caller — both are `actorScoped` over `residentsInCirculation` —
          and adding the column up is how a reader checks that for themselves
          without leaving the report.
        */}
        <TableRow>
          <TableCell>All barangays</TableCell>
          <TableCell className="text-right tabular-nums">
            {FIGURE.format(total)}
          </TableCell>
        </TableRow>
      </TableFooter>
    </Table>
  );
}

/**
 * One column header: a link to the same report sorted by that column.
 *
 * The arrow is rendered only on the column actually in effect, so the header
 * says what the rows are in rather than offering two directions at once.
 * `aria-sort` carries the same fact to a screen reader, which is the half a
 * glyph cannot.
 */
function ColumnHead({
  query,
  column,
  label,
  className,
}: {
  readonly query: ReportQuery;
  readonly column: ReportSort;
  readonly label: string;
  readonly className?: string;
}) {
  const active = query.sort === column;
  const direction = nextReportDirection(query, column);

  return (
    <TableHead
      className={className}
      aria-sort={
        active ? (query.direction === "asc" ? "ascending" : "descending") : "none"
      }
    >
      <Link
        href={`/reports/${REPORT.key}${reportAddress(query, { sort: column, direction })}`}
        className="underline-offset-4 hover:underline"
      >
        {label}
        {active ? (query.direction === "asc" ? " ↑" : " ↓") : null}
      </Link>
    </TableHead>
  );
}
