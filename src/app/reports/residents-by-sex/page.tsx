import type { Metadata } from "next";
import { notFound } from "next/navigation";

import type { ReportSexPayload } from "@/app/api/reports/payload";
import { sexResidentsHref } from "@/app/dashboard/metric-links";
import { SEX_LABELS } from "@/app/residents/labels";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { REPORTS } from "@/modules/reports/contract";
import {
  breakdownRows,
  orderedReportRows,
  reportOrderingRequested,
  reportQuery,
} from "@/modules/reports/query-contract";
import { RESIDENT_SEXES } from "@/modules/residents/contract";

import { reportPageAccess } from "../access";
import { ReportBreakdownTable } from "../breakdown-table";
import { ReportPageHeader, ReportRefusal } from "../report-page";

const REPORT = REPORTS["residents-by-sex"];

export const metadata: Metadata = {
  title: REPORT.title,
  description: REPORT.description,
};

/**
 * §53's residents-by-sex report (PRD §22.1, §33, §39, §47, §49, §50.1, §53,
 * §61, §63; tickets 119, 127 and 129).
 *
 * `../residents-by-age-group/page.tsx`'s shape over one of §49's two registry
 * distributions, and **core** for the same reason: §49's own widget is this
 * figure, read through the same aggregate.
 *
 * **Both of §39's values are rows, whatever the register holds.** The endpoint
 * answers a total record over the column's declared tuple and `breakdownRows`
 * walks `RESIDENT_SEXES`, so a municipality that has registered no women shows
 * a row reading `0` rather than one row. A reader who sees one instrument where
 * they expected two has learnt nothing about the second.
 *
 * `RESIDENT_SEXES` from the *contract* rather than the column's `enumValues`,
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
export default async function ResidentsBySexReportPage({
  searchParams,
}: PageProps<"/reports/residents-by-sex">) {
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
  const report = await serverApiFetch<ReportSexPayload>(
    "/api/reports/residents-by-sex",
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
    ? breakdownRows(RESIDENT_SEXES, report.data.counts, SEX_LABELS)
    : [];
  const rows = ordered ? orderedReportRows(declared, query) : declared;

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <ReportPageHeader report={REPORT} />

      {report.ok ? (
        rows.every((row) => row.total === 0) ? (
          /*
            This report's own empty state (§53). §39 declares both values and
            both are always rows, so "empty" is every one of them at zero rather
            than no rows at all — which means the records this reader can reach
            hold nobody yet, and not that the question was never asked. A
            failure is a non-2xx carrying §85's error object, which is the
            branch below.
          */
          <p className="text-muted-foreground">
            No residents matched this report. Both recorded values are counted,
            so this means the records you can reach hold nobody yet.
          </p>
        ) : (
          <ReportBreakdownTable
            report={REPORT.key}
            rows={rows}
            query={query}
            ordered={ordered}
            valueLabel="Sex"
            residentsHref={sexResidentsHref}
            caption="Every value the register records, including one this municipality has nobody under. Archived and merged records are not counted."
          />
        )
      ) : (
        <ApiErrorAlert error={report.error} />
      )}
    </main>
  );
}
