import Link from "next/link";

import type { ReportDataQualityEntry } from "@/app/api/reports/payload";
import { barangayResidentsHref } from "@/app/dashboard/metric-links";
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
import type { ReportQuery, ReportSort } from "@/modules/reports/query-contract";
import { INCOMPLETE_ADDRESS_LABEL } from "@/modules/reports/incomplete-address";
import {
  IMPLAUSIBLE_AGE_YEARS,
  SUSPECT_DATE_REASON_LABELS,
  SUSPECT_DATE_REASONS,
} from "@/modules/reports/suspect-date-of-birth";

import { nextReportDirection, reportAddress } from "../query";

const FIGURE = new Intl.NumberFormat();

/**
 * §53's data-quality report, as a table (PRD §39, §41, §50.1, §53; ticket 130).
 *
 * **The rules are printed beside the figures**, which is the acceptance
 * criterion "the rule stated beside the report" and is the difference between
 * a work list and a list of accusations. A clerk asked why their record is
 * counted has to be answerable in one sentence, and the sentence has to be the
 * same one tomorrow — so the report states each rule, and the bounds it
 * actually used, rather than leaving a reader to infer them from the rows.
 *
 * **It says out loud that the date rule flags real people.** Somebody born on
 * 1 January is on this list, and that is the rule working rather than failing:
 * "1 January of a year" is the commonest way an unknown birthday enters a
 * register, and the cost of the false positive is one glance. A report that
 * hid this would be one whose readers eventually decide the numbers are wrong.
 *
 * **`total` is not the sum of the two columns**, and the caption says so: a
 * record with an empty address *and* a placeholder birthday is one visit, not
 * two. It is what the rows are ordered by, because it is the size of the job.
 *
 * Each row links at the barangay's own resident list. It cannot link at the
 * *offending* records, because §52 has no filter for either rule — and
 * inventing one would be a second, unindexed filter language on the registry's
 * list for one report's benefit. The barangay's list is where the corrections
 * are made, which is the honest destination.
 */
export function DataQualityTable({
  entries,
  rule,
  query,
}: {
  readonly entries: readonly ReportDataQualityEntry[];
  readonly rule: {
    readonly latestPlausible: string;
    readonly earliestPlausible: string;
  };
  readonly query: ReportQuery;
}) {
  const totals = entries.reduce(
    (running, entry) => ({
      incompleteAddress: running.incompleteAddress + entry.incompleteAddress,
      suspectDateOfBirth:
        running.suspectDateOfBirth + entry.suspectDateOfBirth,
      total: running.total + entry.total,
    }),
    { incompleteAddress: 0, suspectDateOfBirth: 0, total: 0 },
  );

  return (
    <>
      <section className="flex flex-col gap-2 rounded-xl border p-4 text-sm">
        <h2 className="font-medium">What this report counts</h2>
        <p className="text-muted-foreground">
          <strong>Address:</strong> {INCOMPLETE_ADDRESS_LABEL}. Each of the
          three is optional on its own — a purok is not universal and a house on
          an unnamed road still has a resident — so a record is counted only
          when none of them places the resident.
        </p>
        <p className="text-muted-foreground">
          {/*
            `date_of_birth` is `notNull`, so nothing can be missing; the rule is
            what "suspect" means and it is fixed in
            `@/modules/reports/suspect-date-of-birth`. The reasons are walked
            from the tuple, so a fourth one appears here without anybody
            remembering to add it.
          */}
          <strong>Date of birth:</strong> a date of birth cannot be blank, so
          this counts the ones that cannot be right —{" "}
          {SUSPECT_DATE_REASONS.map(
            (reason) => SUSPECT_DATE_REASON_LABELS[reason],
          )
            .join("; ")
            .toLowerCase()}
          . Read today as {rule.latestPlausible}, so anything after that day is
          future-dated and anything before {rule.earliestPlausible} is over{" "}
          {IMPLAUSIBLE_AGE_YEARS} years old. People really are born on 1
          January; those records are listed so somebody can check them, not
          because they are wrong.
        </p>
      </section>

      <Table>
        <TableCaption>
          Every barangay you can reach, including those with nothing to correct.
          Archived and merged records are not counted. A record with both
          problems is counted once in <em>Records affected</em>, so that column
          is not the sum of the other two.
        </TableCaption>
        <TableHeader>
          <TableRow>
            <ColumnHead query={query} column="name" label="Barangay" />
            <TableHead className="text-right">No address</TableHead>
            <TableHead className="text-right">Suspect birth date</TableHead>
            <ColumnHead
              query={query}
              column="total"
              label="Records affected"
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
                {FIGURE.format(entry.incompleteAddress)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {FIGURE.format(entry.suspectDateOfBirth)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {FIGURE.format(entry.total)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell>All barangays</TableCell>
            <TableCell className="text-right tabular-nums">
              {FIGURE.format(totals.incompleteAddress)}
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {FIGURE.format(totals.suspectDateOfBirth)}
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {FIGURE.format(totals.total)}
            </TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </>
  );
}

/**
 * One sortable column header.
 *
 * Only two of the four are sortable, and that is `REPORT_SORTS`' doing rather
 * than an omission here: the report module offers one ordering vocabulary —
 * *which is biggest* and *where is the one I am looking for* — and the two
 * per-issue columns are read against `Records affected` rather than sorted on
 * their own. Widening `REPORT_SORTS` for one report would make every other
 * report's contract carry a sort it has no column for.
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
        href={`/reports/data-quality-issues${reportAddress(query, { sort: column, direction })}`}
        className="underline-offset-4 hover:underline"
      >
        {label}
        {active ? (query.direction === "asc" ? " ↑" : " ↓") : null}
      </Link>
    </TableHead>
  );
}
