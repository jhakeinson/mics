import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { ReportDataQualityPayload } from "@/app/api/reports/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { REPORTS } from "@/modules/reports/contract";
import { reportQuery } from "@/modules/reports/query-contract";

import { reportPageAccess } from "../access";
import { reportParams } from "../query";
import { DataQualityTable } from "./quality-table";

const REPORT = REPORTS["data-quality-issues"];

export const metadata: Metadata = {
  title: REPORT.title,
  description: REPORT.description,
};

/**
 * §53's data-quality report (PRD §22.1, §33, §39, §41, §47, §50.1, §53, §61,
 * §63, §78; tickets 127 and 130).
 *
 * `residents-by-barangay/page.tsx`'s five steps over a report that is
 * **advanced** — the page 404s for a municipality `advanced_reports` has not
 * reached, exactly as the index omits it.
 *
 * **No window, deliberately**, which is what separates this from the two
 * activity reports beside it. They are about a period and refuse an
 * unreadable one; this is a statement about the register *as it stands*, and a
 * date range on it would invite the reading "records that became wrong in
 * March", which is not a thing the data says. So it parses `reportQuery` —
 * total and forgiving — and there is nothing here for a refusal to be about.
 *
 * **The rule comes back with the rows and is printed.** A count of suspect
 * dates with no rule beside it is a number nobody can act on or reproduce, so
 * the endpoint answers with the bounds it used and the table states them
 * (`./quality-table.tsx`).
 */
export default async function DataQualityIssuesReportPage({
  searchParams,
}: PageProps<"/reports/data-quality-issues">) {
  const [access, params] = await Promise.all([
    reportPageAccess(REPORT.key),
    searchParams,
  ]);

  if (access === null || !access.available) {
    notFound();
  }

  if (!access.mayRead) {
    return (
      <FailureState
        title="This report is not available"
        message="Your account cannot read this municipality's reports. Ask a municipal administrator if you need to."
      />
    );
  }

  const query = reportQuery.parse(params);
  const report = await serverApiFetch<ReportDataQualityPayload>(
    `/api/reports/data-quality-issues${reportParams(query)}`,
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <Link
          href="/reports"
          className="text-sm text-muted-foreground underline-offset-4 hover:underline"
        >
          Back to reports
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">{REPORT.title}</h1>
        <p className="text-muted-foreground">{REPORT.description}</p>
      </header>

      {report.ok ? (
        report.data.entries.length === 0 ? (
          /*
            No rows matched, said out loud (§53), in this report's own terms.
            Every barangay in scope is a row here — at zero when its register is
            clean — so an empty answer is "no barangays" rather than "nothing to
            correct", and those are different things to act on. A failure is the
            branch below and carries §85's error object.
          */
          <p className="text-muted-foreground">
            No barangays matched this report. Issues are counted per barangay,
            so this municipality&apos;s barangays have to be set up before it
            has anything to show.
          </p>
        ) : (
          <DataQualityTable
            entries={report.data.entries}
            rule={report.data.rule}
            query={query}
          />
        )
      ) : (
        <ApiErrorAlert error={report.error} />
      )}
    </main>
  );
}
