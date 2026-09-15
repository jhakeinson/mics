import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { ReportActivityPayload } from "@/app/api/reports/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { REPORTS, type ReportKey } from "@/modules/reports/contract";
import { reportQuery } from "@/modules/reports/query-contract";
import { reportWindowRequest, resolveReportWindow } from "@/modules/reports/window";

import { reportPageAccess } from "./access";
import { RegistryActivityTable } from "./activity-table";
import { reportWindowParams } from "./query";
import { ReportWindowControls, ReportWindowRefusal } from "./window-controls";

/**
 * §53's two activity reports, as one page (PRD §22.1, §33, §47, §48, §50.1,
 * §53, §61, §63, §78, §85; tickets 120, 127 and 130).
 *
 * **`residents-by-barangay/page.tsx`'s five steps with one step changed**, and
 * it is the step this ticket is about:
 *
 * 1. Resolve the caller's standing through `reportPageAccess`, naming which
 *    report this is, and 404 when there is no municipality to report on.
 * 2. Ask whether *this* report exists here — `reportOffered` over the tier in
 *    `@/modules/reports/contract`, which for these two is **advanced**: the
 *    page 404s for a municipality `advanced_reports` has not reached, exactly
 *    as the index omits it. The flag is asked before the permission here and
 *    after it in the route handler, and both orders are deliberate
 *    (`./access.ts`).
 * 3. Refuse a reader without `org:report:read` with a message rather than a
 *    404: they are a member of this municipality and already know it exists.
 * 4. **Parse the address through a contract that refuses.** This is the
 *    departure from every other list and report on the platform, and
 *    `@/modules/reports/window` is where it is argued: a forgiving filter
 *    widens a list the reader can see, and a forgiving *window* silently
 *    answers a different question under the heading the reader supplied. So a
 *    malformed, half-open, backwards or over-long period renders a stated
 *    refusal and **no figures at all** — never the ordinary thirty days
 *    wearing the reader's dates. The endpoint refuses the same address with
 *    §85's 422; this is the same rule read without throwing, so the two cannot
 *    disagree about which windows are acceptable.
 * 5. Render the rows, or say that none matched.
 *
 * **The page queries nothing of its own.** It reads the report endpoint as the
 * signed-in user, so the §21.3 permission, the §22.1 scope and the §33 gate
 * governing that route govern this page too (ADR-0001's amendment). The rows
 * are the route's answer: a barangay employee's report holds their own
 * barangay because the aggregate was computed under their scope, not because
 * anything here filtered what arrived.
 *
 * **The window rendered is the endpoint's and not a second reading.** It comes
 * back on the payload — the two days that actually reached the `WHERE` — so a
 * report run a moment before midnight states the period it was taken over
 * rather than the one a second call to the clock would produce (§78). Only the
 * refusal path, which has no payload, resolves a window locally, and it does
 * so purely to fill the boxes the reader is correcting.
 *
 * **`no-store`**, for `residents-by-barangay`'s reason: a report is run
 * deliberately, read carefully and copied out of the screen, so the figure has
 * to be the register's at the moment it was asked for.
 */
export async function RegistryActivityReportPage({
  report,
  searchParams,
}: {
  readonly report: Extract<ReportKey, "recently-registered" | "recently-modified">;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [access, params] = await Promise.all([
    reportPageAccess(report),
    searchParams,
  ]);

  if (access === null || !access.available) {
    notFound();
  }

  const definition = REPORTS[report];

  if (!access.mayRead) {
    return (
      <ReportFrame definition={definition}>
        <FailureState
          title="This report is not available"
          message="Your account cannot read this municipality's reports. Ask a municipal administrator if you need to."
        />
      </ReportFrame>
    );
  }

  const request = reportWindowRequest(params);

  if (!request.ok) {
    /*
      The refusal, and no report beneath it. The controls are still rendered so
      the correction is one edit — filled from §48's window, because the days
      the reader sent are the ones that will not parse and echoing them back
      would put an unusable value in a date input.

      **The ordering survives the refusal**, which is why it is re-parsed here
      rather than written out as the defaults. `reportQuery` is total and
      shares its ordering group with `reportWindowQuery`, so it reads the same
      two fields off the same address and cannot throw — a reader who was
      sorting by name, mistyped a date and corrected it would otherwise get
      their report back ordered by total, having changed nothing about the
      sort. Restating `{ sort: "total", direction: "desc" }` would also have
      been a second copy of `DEFAULT_REPORT_SORT`.
    */
    const ordering = reportQuery.parse(params);

    return (
      <ReportFrame definition={definition}>
        <ReportWindowControls
          report={report}
          window={resolveReportWindow(ordering)}
          query={ordering}
          chosen={false}
        />
        <ReportWindowRefusal invalid={request.invalid} />
      </ReportFrame>
    );
  }

  const { query } = request;
  const answer = await serverApiFetch<ReportActivityPayload>(
    `/api/reports/${report}${reportWindowParams(query)}`,
    { cache: "no-store" },
  );

  return (
    <ReportFrame definition={definition}>
      <ReportWindowControls
        report={report}
        window={answer.ok ? answer.data.window : resolveReportWindow(query)}
        query={query}
        chosen={query.from !== undefined && query.to !== undefined}
      />

      {answer.ok ? (
        answer.data.entries.length === 0 ? (
          /*
            No rows matched, said out loud (§53), and the sentence is about what
            *this* report's empty answer means. Every barangay in scope is a
            row here — at zero when it filed nothing — so an empty answer is
            never "no activity"; it is "no barangays", which for a municipal
            reader means the roster has not been set up and for a barangay
            reader means their unit was removed from under them. A failure is
            the branch below and carries §85's error object, so the two can
            never be mistaken for each other.
          */
          <p className="text-muted-foreground">
            No barangays matched this report. Activity is counted per barangay,
            so this municipality&apos;s barangays have to be set up before it
            has anything to show.
          </p>
        ) : (
          <RegistryActivityTable
            subject={report}
            entries={answer.data.entries}
            window={answer.data.window}
            query={query}
          />
        )
      ) : (
        <ApiErrorAlert error={answer.error} />
      )}
    </ReportFrame>
  );
}

function ReportFrame({
  definition,
  children,
}: {
  readonly definition: (typeof REPORTS)[ReportKey];
  readonly children: ReactNode;
}) {
  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <Link
          href="/reports"
          className="text-sm text-muted-foreground underline-offset-4 hover:underline"
        >
          Back to reports
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">
          {definition.title}
        </h1>
        <p className="text-muted-foreground">{definition.description}</p>
      </header>
      {children}
    </main>
  );
}
