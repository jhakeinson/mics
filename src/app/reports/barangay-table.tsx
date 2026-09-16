import Link from "next/link";

import type { ReportBarangayEntry } from "@/app/api/reports/payload";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { ReportKey } from "@/modules/reports/contract";
import type { ReportQuery } from "@/modules/reports/query-contract";

import { ReportColumnHead } from "./column-head";
import { REPORT_FIGURE } from "./figure";

/**
 * A §53 report over the barangays, as a table (PRD §50, §50.1, §52, §53;
 * tickets 118, 127 and 129).
 *
 * **One component for the three reports whose row is "a barangay, and how many
 * of its residents"** — the population (ticket 127) and ticket 129's minors and senior
 * citizens. ticket 127 built this for the first of them and predicted the others
 * would copy it; they are the same table with a different caption, a different
 * column heading and a different destination for a row's link, so they are this
 * table with three parameters rather than three files that have to be kept in
 * step. What must not vary — that every barangay is a row, that the rows are
 * rendered in the order they arrived, that the footer is the column's own sum —
 * is then not a thing each report can get wrong on its own.
 *
 * **It renders what it was given and narrows nothing.** The rows are the
 * endpoint's answer under the caller's resolved scope, already in the order the
 * address asked for — there is no sorting, no slicing and no filtering here,
 * which is what keeps the report and the endpoint from having two opinions
 * about it (§50.1, CODING_STANDARDS 4.7, 6.5).
 *
 * **Every barangay is a row, including the ones at zero**, because the
 * aggregate lists them and this does nothing to filter them back out. The unit
 * that has registered nobody is the one a consolidator or a programme planner
 * is looking for, and its link opens the empty list that proves it.
 *
 * **Each row links to the residents behind its figure**, through §48's own
 * address builders rather than a second address written here: the figure and
 * the list its link opens are the same predicate reached from two places
 * (`src/app/dashboard/metric-links.ts`). The builder is a parameter because it
 * is the one thing that differs — the population links at the barangay, and
 * ticket 129's two at the barangay crossed with §40's group — and each report
 * passes the one that names exactly the filters its own figure was counted
 * under. Links and not click handlers, so a row can be middle-clicked, copied
 * and shared (CODING_STANDARDS 6.5).
 *
 * The narrow contract files and never `@/modules/reports`, which re-exports the
 * repository and the database with it (CODING_STANDARDS 6.6).
 */
export function ReportBarangayTable({
  report,
  entries,
  query,
  caption,
  figureLabel,
  residentsHref,
}: {
  /** Which report this is, for the address its column headers link to. */
  readonly report: ReportKey;
  readonly entries: readonly ReportBarangayEntry[];
  readonly query: ReportQuery;
  /**
   * What the figures cover, in this report's own words.
   *
   * Said out loud because it is the one thing about these reports a reader
   * cannot check from the rows: a barangay with nobody in it looks identical to
   * a barangay this reader cannot see, and only one of those is what is
   * happening.
   */
  readonly caption: string;
  /** The figure column's heading — "Residents", "Minors", "Senior citizens". */
  readonly figureLabel: string;
  /** §48's own address for the residents behind one barangay's figure. */
  readonly residentsHref: (barangayId: string) => string;
}) {
  const total = entries.reduce((running, entry) => running + entry.total, 0);

  return (
    <Table>
      <TableCaption>{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <ReportColumnHead
            report={report}
            query={query}
            column="name"
            label="Barangay"
          />
          <ReportColumnHead
            report={report}
            query={query}
            column="total"
            label={figureLabel}
            className="text-right"
          />
        </TableRow>
      </TableHeader>
      <TableBody>
        {entries.map((entry) => (
          <TableRow key={entry.barangayId}>
            <TableCell>
              <Link
                href={residentsHref(entry.barangayId)}
                className="underline-offset-4 hover:underline"
              >
                {entry.name}
              </Link>
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {REPORT_FIGURE.format(entry.total)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
      <TableFooter>
        {/*
          The rows' own sum, computed here rather than asked of a second
          endpoint. For the population it is what §48's total-residents figure
          answers for the same caller; for ticket 129's two it is what the age-group
          report's corresponding figure answers. Adding the column up is how a
          reader checks either for themselves without leaving the report.
        */}
        <TableRow>
          <TableCell>All barangays</TableCell>
          <TableCell className="text-right tabular-nums">
            {REPORT_FIGURE.format(total)}
          </TableCell>
        </TableRow>
      </TableFooter>
    </Table>
  );
}

