import type { Metadata } from "next";
import { notFound } from "next/navigation";

import type { ReportCivilStatusPayload } from "@/app/api/reports/payload";
import { civilStatusResidentsHref } from "@/app/dashboard/metric-links";
import { CIVIL_STATUS_LABELS } from "@/app/residents/labels";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { REPORTS } from "@/modules/reports/contract";
import {
  breakdownRows,
  orderedReportRows,
  reportOrderingRequested,
  reportQuery,
} from "@/modules/reports/query-contract";
import { CIVIL_STATUSES } from "@/modules/residents/contract";

import { reportPageAccess } from "../access";
import { ReportBreakdownTable } from "../breakdown-table";
import { ReportPageHeader, ReportRefusal } from "../report-page";

const REPORT = REPORTS["residents-by-civil-status"];

export const metadata: Metadata = {
  title: REPORT.title,
  description: REPORT.description,
};

/**
 * §53's residents-by-civil-status report (PRD §22.1, §33, §39, §47, §49,
 * §50.1, §53, §61, §63; tickets 119, 127 and 129).
 *
 * `./residents-by-sex/page.tsx`'s shape over the other of §49's two registry
 * distributions, and **core** for the same reason: §49's own widget is this
 * figure, read through the same aggregate.
 *
 * **All six of §39's instruments are rows, whatever the register holds** — and
 * the promise matters more here than anywhere else on this surface. `SEPARATED`,
 * `ANNULLED` and `DIVORCED` are rare enough in a small municipality that no
 * rows is the ordinary case, so a report listing only what somebody holds would
 * be indistinguishable from one where the question was never asked. `ANNULLED`
 * and `DIVORCED` are two rows because they are two different things in
 * Philippine law.
 *
 * `CIVIL_STATUSES` from the *contract* rather than the column's `enumValues`,
 * because this is a page: the contract tuple is the pure declaration a
 * `"use client"` form may read (CODING_STANDARDS 6.6), and
 * `tests/unit/resident-contract.test.ts` pins it equal to the `pgEnum` the
 * aggregate folds onto — which is what makes the record's keys and this walk
 * the same set.
 *
 * **A row at zero links too**, and that is the point rather than a courtesy:
 * the address is where a reader checks the claim, and the registry answers with
 * the empty state that proves the figure.
 *
 * `no-store`, for `../residents-by-barangay/page.tsx`'s reason.
 */
export default async function ResidentsByCivilStatusReportPage({
  searchParams,
}: PageProps<"/reports/residents-by-civil-status">) {
  const [access, params] = await Promise.all([
    reportPageAccess(REPORT.key),
    searchParams,
  ]);

  if (access === null || !access.available) {
    notFound();
  }

  if (!access.mayRead) {
    return <ReportRefusal />;
  }

  const query = reportQuery.parse(params);
  const report = await serverApiFetch<ReportCivilStatusPayload>(
    "/api/reports/residents-by-civil-status",
    { cache: "no-store" },
  );

  /*
    **The bare address is the domain's own declared order, not `total desc`.**
    §40's groups run minor, adult, senior because that is age order, and §39's
    values run in the order the register's forms offer them — so a reader who
    opened a report called "by age group" meets the age groups, not the biggest
    figure. An address that names a sort is honoured as it is everywhere else;
    `reportOrderingRequested` is where that distinction is argued.
  */
  const ordered = reportOrderingRequested(params);
  const declared = report.ok
    ? breakdownRows(CIVIL_STATUSES, report.data.counts, CIVIL_STATUS_LABELS)
    : [];
  const rows = ordered ? orderedReportRows(declared, query) : declared;

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <ReportPageHeader report={REPORT} />

      {report.ok ? (
        rows.every((row) => row.total === 0) ? (
          /*
            This report's own empty state (§53). §39 declares all six
            instruments and all six are always rows, so "empty" is every one of
            them at zero rather than no rows at all — which means the records this reader can reach
            hold nobody yet, and not that the question was never asked. A
            failure is a non-2xx carrying §85's error object, which is the
            branch below.
          */
          <p className="text-muted-foreground">
            No residents matched this report. All six civil statuses are
            counted, so this means the records you can reach hold nobody yet.
          </p>
        ) : (
          <ReportBreakdownTable
            report={REPORT.key}
            rows={rows}
            query={query}
            ordered={ordered}
            valueLabel="Civil status"
            residentsHref={civilStatusResidentsHref}
            caption="All six civil statuses, including the ones this municipality has nobody under. Archived and merged records are not counted."
          />
        )
      ) : (
        <ApiErrorAlert error={report.error} />
      )}
    </main>
  );
}
