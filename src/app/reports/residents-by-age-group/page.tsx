import type { Metadata } from "next";
import { notFound } from "next/navigation";

import type { ReportAgeGroupsPayload } from "@/app/api/reports/payload";
import { ageGroupHref } from "@/app/dashboard/metric-links";
import { AGE_GROUP_PLURAL_LABELS } from "@/app/residents/labels";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { REPORTS } from "@/modules/reports/contract";
import {
  breakdownRows,
  orderedReportRows,
  reportOrderingRequested,
  reportQuery,
} from "@/modules/reports/query-contract";
import { AGE_GROUPS } from "@/modules/residents/classification";

import { reportPageAccess } from "../access";
import { ReportBreakdownTable } from "../breakdown-table";
import { ReportPageHeader, ReportRefusal } from "../report-page";

const REPORT = REPORTS["residents-by-age-group"];

export const metadata: Metadata = {
  title: REPORT.title,
  description: REPORT.description,
};

/**
 * §53's residents-by-age-group report (PRD §22.1, §33, §40, §47, §50.1, §53,
 * §61, §63; tickets 117, 127 and 129).
 *
 * Ticket 127's five steps, over a distribution rather than a list of barangays.
 * **Core**, so it is here for every tenant and reachable with
 * `advanced_reports` off given `org:report:read`.
 *
 * **The payload is a total record and the rows are made from it here.** The
 * endpoint answers `{ counts }` keyed by the whole of §40's tuple — a group
 * nobody falls into reads `0` rather than being absent — and `breakdownRows`
 * walks `AGE_GROUPS` to turn that into rows, so the promise survives the
 * journey to the screen rather than being reconstructed from whatever keys
 * happened to arrive.
 *
 * **The labels are applied here and not on the wire**, because they are the
 * registry's vocabulary: `AGE_GROUP_PLURAL_LABELS` is the same file the
 * resident's own page and §48's cards read, so this report and the list a row
 * links at cannot call a group two things (CODING_STANDARDS 9.3). The *plural*
 * map, because a figure beside a number reads as "Senior citizens" and as
 * nothing else.
 *
 * **The ordering is the address's**, applied by `orderedReportRows` over rows
 * whose base order is §40's own age order — which is total, so two groups the
 * chosen sort cannot separate keep it and two loads of one address cannot swap
 * them.
 *
 * **Nothing about the *boundaries* is on this page.** Which dates of birth fall
 * in which group was decided by `birthDateRangeForAgeGroup` against the
 * request's one basis, inside the endpoint's aggregate — so this report, §48's
 * card and the list a row opens are three readings of one function against one
 * municipality's thresholds (ADR-0020, #75, #76). A hand-written age range
 * anywhere on this surface is what that arrangement exists to prevent.
 *
 * `no-store`, for `../residents-by-barangay/page.tsx`'s reason.
 */
export default async function ResidentsByAgeGroupReportPage({
  searchParams,
}: PageProps<"/reports/residents-by-age-group">) {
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
  const report = await serverApiFetch<ReportAgeGroupsPayload>(
    "/api/reports/residents-by-age-group",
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
    ? breakdownRows(AGE_GROUPS, report.data.counts, AGE_GROUP_PLURAL_LABELS)
    : [];
  const rows = ordered ? orderedReportRows(declared, query) : declared;

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <ReportPageHeader report={REPORT} />

      {report.ok ? (
        rows.every((row) => row.total === 0) ? (
          /*
            **This report's own empty state** (§53), and it is a different
            sentence from a barangay report's because the rows can never be
            absent: §40 declares three groups and all three are always here, so
            "empty" is every one of them at zero rather than no rows at all.
            What that means is that the register itself holds nobody this reader
            can see — which is a thing to act on, and not what a table of three
            zeroes would have said.

            A failure looks nothing like this: it is a non-2xx carrying §85's
            error object, which is the branch below.
          */
          <p className="text-muted-foreground">
            No residents matched this report. Every age group is counted, so this
            means the records you can reach hold nobody yet.
          </p>
        ) : (
          <ReportBreakdownTable
            report={REPORT.key}
            rows={rows}
            query={query}
            ordered={ordered}
            valueLabel="Age group"
            residentsHref={ageGroupHref}
            caption="All three age groups, including any this municipality has nobody in. Who falls in which group is worked out as this report is read, from this municipality's own age thresholds. Archived and merged records are not counted."
          />
        )
      ) : (
        <ApiErrorAlert error={report.error} />
      )}
    </main>
  );
}
