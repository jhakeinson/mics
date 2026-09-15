import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { ReportBarangayPopulationPayload } from "@/app/api/reports/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { REPORTS } from "@/modules/reports/contract";
import { reportQuery } from "@/modules/reports/query-contract";

import { reportPageAccess } from "../access";
import { reportParams } from "../query";
import { BarangayPopulationTable } from "./population-table";

const REPORT = REPORTS["residents-by-barangay"];

export const metadata: Metadata = {
  title: REPORT.title,
  description: REPORT.description,
};

/**
 * §53's residents-by-barangay report (PRD §22.1, §33, §47, §50.1, §53, §61,
 * §63, §82; tickets 118 and 127).
 *
 * **The shape tickets 129 to 133 copy.** A report page is five steps and nothing
 * else:
 *
 * 1. Resolve the caller's standing once, through the module's shared
 *    `reportPageAccess`, naming which report this is, and 404 when there is no
 *    municipality to report on.
 * 2. Ask whether *this* report exists here — the same `reportOffered` predicate
 *    the index lists from, over the tier declared in
 *    `@/modules/reports/contract`, so the page and the index cannot disagree
 *    about a report. This one is **core**,
 *    so it is there for every tenant and is reachable with `advanced_reports`
 *    off; an advanced report's page 404s for a municipality the rollout has
 *    not reached. The flag is asked before the permission here and after it in
 *    the route handler, and both orders are deliberate — see `../access.ts`.
 * 3. Refuse a reader without `org:report:read` with a message rather than a
 *    404: they are a member of this municipality and already know it exists.
 * 4. Parse the address through the report module's own contract — the parse is
 *    total, so a hand-edited parameter yields the ordinary report rather than
 *    an error boundary — and hand it to the endpoint unchanged.
 * 5. Render the rows, or say that none matched.
 *
 * **The page queries nothing of its own.** It reads
 * `/api/reports/residents-by-barangay` as the signed-in user, so the §21.3
 * permission, the §22.1 scope and the §33 gate governing that route govern
 * this page too, and there is no privileged internal path beside it
 * (ADR-0001's amendment). In particular **the rows are the route's answer**: a
 * barangay employee's report holds their own barangay because the aggregate
 * was computed under their scope, not because anything here filtered what
 * arrived (§22.1, §61, CODING_STANDARDS 1.2).
 *
 * **The ordering is in the address and nowhere else** (§50.1,
 * CODING_STANDARDS 6.5), so this report can be bookmarked and shared and comes
 * back as the same report. Nothing about *which rows* is in the address at
 * all: the query contract names no municipality and no barangay, which is why
 * a barangay user's report covers their own barangay however the parameters
 * are supplied.
 *
 * **`no-store`, and deliberately not the dashboard's cached read.** §48's
 * population-by-barangay widget reads the same aggregate under ADR-0004's key
 * with `tags: ["dashboard"]`, invalidated by every resident write (ticket
 * 113), and that is right for a card somebody glances at on the way past. A
 * report is not glanced at: it is run deliberately, read carefully, and often
 * copied out of the screen into somewhere the platform cannot correct — so the
 * figure has to be the register's at the moment it was asked for, not the
 * register's at the last write that happened to name a tag.
 *
 * Reusing the `dashboard` tag would also tie a report's freshness to a
 * widget's invalidation contract, which is a coupling neither surface asked
 * for; a report tag is worth introducing when there is a report whose read is
 * expensive, and this one is a single indexed aggregate over the tenant's own
 * barangays. §50's registry list sets the same precedent for the same reason.
 */
export default async function ResidentsByBarangayReportPage({
  searchParams,
}: PageProps<"/reports/residents-by-barangay">) {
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
  const report = await serverApiFetch<ReportBarangayPopulationPayload>(
    `/api/reports/residents-by-barangay${reportParams(query)}`,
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
            **No rows matched, said out loud** (§53). An empty report and a
            failed one must not look alike, and they do not: a failure is a
            non-2xx carrying §85's error object, which is the branch below.

            The sentence is about what *this* report's empty answer means
            rather than a generic "no data". Every barangay in the reader's
            scope is in this report, including the ones that have registered
            nobody — so an empty answer is not "no residents", it is "no
            barangays", which for a municipal reader means the roster has not
            been set up and for a barangay reader means their unit was removed
            from under them. Both are things to act on, and neither is what a
            blank table would have said.
          */
          <p className="text-muted-foreground">
            No barangays matched this report. Residents are counted per
            barangay, so this municipality&apos;s barangays have to be set up
            before it has anything to show.
          </p>
        ) : (
          <BarangayPopulationTable entries={report.data.entries} query={query} />
        )
      ) : (
        <ApiErrorAlert error={report.error} />
      )}
    </main>
  );
}
