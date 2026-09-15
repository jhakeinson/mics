import Link from "next/link";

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
import type { BreakdownRow, ReportQuery } from "@/modules/reports/query-contract";

import { ReportColumnHead } from "./column-head";
import { REPORT_FIGURE } from "./figure";

/**
 * A §53 report over a **closed** value set, as a table (PRD §39, §40, §49,
 * §50.1, §52, §53; tickets 119, 127 and 129).
 *
 * **One component for the three reports whose rows are a domain's declared
 * values** — §40's age groups and §39's sexes and civil statuses. They differ
 * in their caption, in what the figure column is called and in which §52 filter
 * a row links at, and in nothing else.
 *
 * **Every declared value is a row, including the ones at zero, and that is not
 * this component's doing.** The rows arrive already walked over the domain's
 * own tuple (`breakdownRows` in `@/modules/reports/query-contract`), so a civil
 * status nobody holds is a row reading `0` rather than a row that is missing —
 * which is the difference between *nobody here is widowed* and *nobody recorded
 * it*. This table renders what it was given and filters nothing back out, which
 * is the one way it could lose that.
 *
 * **A row at zero links too, and its link is the point rather than a
 * courtesy.** "Nobody here is widowed" is a claim, and the address is where a
 * reader checks it: the registry opens, filtered, and answers with the empty
 * state that proves the figure. A zero rendered as plain text would leave them
 * nothing to verify it against (`src/app/dashboard/metric-links.ts` makes the
 * same argument for §48's charts).
 *
 * **It renders what it was given in the order it was given.** The rows are
 * ordered by the address, applied by `orderedReportRows` on the page — there is
 * no sorting here, which is what keeps the table and the address from having
 * two opinions about it (§50.1, CODING_STANDARDS 6.5).
 *
 * The narrow contract files and never `@/modules/reports`, which re-exports the
 * repository and the database with it (CODING_STANDARDS 6.6).
 */
export function ReportBreakdownTable<Value extends string>({
  report,
  rows,
  query,
  caption,
  valueLabel,
  residentsHref,
  ordered,
}: {
  /** Which report this is, for the address its column headers link to. */
  readonly report: ReportKey;
  readonly rows: readonly BreakdownRow<Value>[];
  readonly query: ReportQuery;
  /** What the figures cover, in this report's own words. */
  readonly caption: string;
  /** The first column's heading — "Age group", "Sex", "Civil status". */
  readonly valueLabel: string;
  /** §48's own address for the residents behind one value's figure. */
  readonly residentsHref: (value: Value) => string;
  /**
   * Whether the address asked for an ordering, or the rows are in the domain's
   * own declared order (ticket 129) — `reportOrderingRequested` in
   * `@/modules/reports/query-contract`, which is where that is argued.
   */
  readonly ordered: boolean;
}) {
  const total = rows.reduce((running, row) => running + row.total, 0);

  return (
    <Table>
      <TableCaption>{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <ReportColumnHead
            report={report}
            query={query}
            column="name"
            label={valueLabel}
            ordered={ordered}
          />
          <ReportColumnHead
            report={report}
            query={query}
            column="total"
            label="Residents"
            className="text-right"
            ordered={ordered}
          />
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.value}>
            <TableCell>
              <Link
                href={residentsHref(row.value)}
                className="underline-offset-4 hover:underline"
              >
                {row.name}
              </Link>
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {REPORT_FIGURE.format(row.total)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
      <TableFooter>
        {/*
          The rows' own sum. Both columns of §39 are `not null`, and §40's three
          groups partition the calendar, so there is no unattributed remainder
          for this to lose — which means it is §48's total-residents figure for
          the same caller, and adding the column up is how a reader checks that
          without leaving the report.
        */}
        <TableRow>
          <TableCell>All residents</TableCell>
          <TableCell className="text-right tabular-nums">
            {REPORT_FIGURE.format(total)}
          </TableCell>
        </TableRow>
      </TableFooter>
    </Table>
  );
}
