import Link from "next/link";

import type { ReportBarangayEntry } from "@/app/api/reports/payload";
import {
  barangayRegistrationsHref,
  barangayUpdatesHref,
} from "@/app/dashboard/metric-links";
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
import type { ReportKey } from "@/modules/reports/contract";
import type { ReportQuery, ReportSort } from "@/modules/reports/query-contract";
import type { ReportWindow } from "@/modules/reports/window";

import { nextReportDirection, reportWindowAddress } from "./query";

const FIGURE = new Intl.NumberFormat();

/**
 * §53's two activity reports, as a table (PRD §48, §50, §50.1, §52, §53;
 * tickets 120, 127 and 130).
 *
 * **One component for both reports**, because they are one shape asked of two
 * columns — which is the same reason `residentDayRange` is written once for
 * `created_at` and `updated_at`. What differs is the heading, the sentence and
 * which §52 filter a row links through, and all three are `subject`'s.
 *
 * It renders what it was given and narrows nothing: the rows are the
 * endpoint's answer under the caller's resolved scope, already in the order
 * the address asked for (§50.1, CODING_STANDARDS 4.7, 6.5).
 *
 * **Every barangay is a row, including the ones at zero.** A unit that filed
 * nothing all quarter is the row a consolidator opens this report for, and its
 * link opens the empty list that proves it.
 *
 * **The period is printed, not merely in the URL.** §48's widget states its
 * thirty days for this reason and a report whose period is the reader's own
 * needs it more: the figure is copied off the screen into places the platform
 * cannot correct, and a count of registrations with no period beside it is not
 * a reading.
 *
 * The column headers are links replacing one field of the address, which is
 * §50.1's manual mode — no client state and nothing to hydrate. They go
 * through `reportWindowAddress`, so sorting keeps the period the reader chose.
 */
export function RegistryActivityTable({
  subject,
  entries,
  window,
  query,
}: {
  readonly subject: Extract<ReportKey, "recently-registered" | "recently-modified">;
  readonly entries: readonly ReportBarangayEntry[];
  readonly window: ReportWindow;
  readonly query: ReportQuery & { readonly from?: string; readonly to?: string };
}) {
  const registered = subject === "recently-registered";
  const total = entries.reduce((running, entry) => running + entry.total, 0);
  const href = registered ? barangayRegistrationsHref : barangayUpdatesHref;

  return (
    <Table>
      <TableCaption>
        {/*
          Three facts a reader cannot get from the rows. The period, because
          the number means nothing without it. That a barangay at zero is a
          barangay that filed nothing rather than one this reader cannot see.
          And, for the modified report, that its figures include the
          registrations — `updated_at` moves on the insert, which is §48's own
          reading and is the kind of overlap a reader would otherwise discover
          by adding the two reports up and getting too many people.
        */}
        {registered
          ? "Residents added to the register"
          : "Records changed, including the ones registered"}{" "}
        between {window.from} and {window.to}, both days included. Every
        barangay you can reach appears, including those with nothing in this
        period. Archived and merged records are not counted.
      </TableCaption>
      <TableHeader>
        <TableRow>
          <ColumnHead
            report={subject}
            query={query}
            column="name"
            label="Barangay"
          />
          <ColumnHead
            report={subject}
            query={query}
            column="total"
            label={registered ? "Registered" : "Changed"}
            className="text-right"
          />
        </TableRow>
      </TableHeader>
      <TableBody>
        {entries.map((entry) => (
          <TableRow key={entry.barangayId}>
            <TableCell>
              {/*
                The residents behind the figure, in §50's own list filtered to
                this barangay and this period — the report does not restate the
                registry. The address is built by the dashboard's link module,
                which is where "which filters does this number mean" is decided
                (`src/app/dashboard/metric-links.ts`).
              */}
              <Link
                href={href(entry.barangayId, window)}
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
          The rows' own sum, so a reader can check the distribution against
          §48's single activity figure for the same window without leaving the
          report — both are `residentDayRange` over the same two days under the
          same scope.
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

/** One column header: a link to the same report, same period, sorted by that
 * column. `../residents-by-barangay/population-table.tsx` is the original. */
function ColumnHead({
  report,
  query,
  column,
  label,
  className,
}: {
  readonly report: ReportKey;
  readonly query: ReportQuery & { readonly from?: string; readonly to?: string };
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
        href={`/reports/${report}${reportWindowAddress(query, { sort: column, direction })}`}
        className="underline-offset-4 hover:underline"
      >
        {label}
        {active ? (query.direction === "asc" ? " ↑" : " ↓") : null}
      </Link>
    </TableHead>
  );
}
