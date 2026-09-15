import type { Metadata } from "next";
import { notFound } from "next/navigation";

import type { ReportBarangayAgeGroupPayload } from "@/app/api/reports/payload";
import { barangayAgeGroupResidentsHref } from "@/app/dashboard/metric-links";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { REPORTS } from "@/modules/reports/contract";
import { reportQuery } from "@/modules/reports/query-contract";

import { reportPageAccess } from "../access";
import { ReportBarangayTable } from "../barangay-table";
import { ReportPageHeader, ReportRefusal } from "../report-page";
import { reportParams } from "../query";

const REPORT = REPORTS["senior-citizens-by-barangay"];

export const metadata: Metadata = {
  title: REPORT.title,
  description: REPORT.description,
};

/**
 * §53's senior-citizens-by-barangay report (PRD §22.1, §33, §40, §47, §50.1, §53, §61,
 * §63, §82; tickets 118, 127 and 129).
 *
 * `../minors-by-barangay/page.tsx`, at the other end of §40's three groups,
 * and every claim that page makes is made here. Ticket 127's five steps, unchanged
 * and deliberately so — resolve the caller's
 * standing once through `reportPageAccess` naming this report; 404 when there
 * is no municipality or when this report is not here; refuse a reader without
 * `org:report:read` with a message rather than a 404, because they are a member
 * of this municipality and already know it exists; parse the address through
 * the report module's own total contract and hand it to the endpoint unchanged;
 * render the rows or say that none matched.
 *
 * **Core**, so it is here for every tenant and reachable with
 * `advanced_reports` off. The flag is asked before the permission on a page and
 * after it in the route handler, and both orders are deliberate — see
 * `../access.ts`.
 *
 * **The page queries nothing of its own.** It reads
 * `/api/reports/senior-citizens-by-barangay` as the signed-in user, so the §21.3
 * permission, the §22.1 scope and the §33 gate governing that route govern this
 * page too (ADR-0001's amendment). In particular **the rows are the route's
 * answer**: a barangay employee's report holds their own barangay because the
 * aggregate was computed under their scope, not because anything here filtered
 * what arrived — and §40's groups were derived from this municipality's own
 * thresholds against the request's one basis, not from a range written on this
 * page (ADR-0020).
 *
 * **The ordering is in the address and nowhere else** (§50.1,
 * CODING_STANDARDS 6.5), so this report can be bookmarked and shared. Nothing
 * about *which* rows is in the address at all: the query contract names no
 * municipality and no barangay.
 *
 * `no-store`, and deliberately not the dashboard's cached read, for the reason
 * `../residents-by-barangay/page.tsx` gives at length: a report is run
 * deliberately, read carefully and often copied out of the screen into
 * somewhere the platform cannot correct.
 */
export default async function SeniorCitizensByBarangayReportPage({
  searchParams,
}: PageProps<"/reports/senior-citizens-by-barangay">) {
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
  const report = await serverApiFetch<ReportBarangayAgeGroupPayload>(
    `/api/reports/senior-citizens-by-barangay${reportParams(query)}`,
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <ReportPageHeader report={REPORT} />

      {report.ok ? (
        report.data.entries.length === 0 ? (
          /*
            **No rows matched, said out loud** (§53). An empty report and a
            failed one must not look alike, and they do not: a failure is a
            non-2xx carrying §85's error object, which is the branch below.

            This report's own empty answer, and not a generic "no data". Every
            barangay in the reader's scope is here including those with no
            senior citizens at all, so an empty answer is not "no senior
            citizens" — it is "no barangays", which for a municipal reader means
            the roster has not been set up and for a barangay reader means their
            unit was removed from under them. Both are things to act on, and a
            barangay that has registered no senior citizens is a row reading
            zero rather than this sentence.
          */
          <p className="text-muted-foreground">
            No barangays matched this report. Senior citizens are counted per
            barangay, so this municipality&apos;s barangays have to be set up
            before it has anything to show.
          </p>
        ) : (
          <ReportBarangayTable
            report={REPORT.key}
            entries={report.data.entries}
            query={query}
            figureLabel="Senior citizens"
            residentsHref={(barangayId) =>
              barangayAgeGroupResidentsHref(barangayId, "SENIOR")
            }
            caption="Every barangay you can reach, including those that have registered no senior citizens. Who counts as a senior citizen is worked out as this report is read, from this municipality's own age thresholds. Archived and merged records are not counted."
          />
        )
      ) : (
        <ApiErrorAlert error={report.error} />
      )}
    </main>
  );
}
