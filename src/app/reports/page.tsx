import type { Metadata } from "next";
import { notFound } from "next/navigation";

import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
// The narrow contract file and never the module barrel; `./access.ts` says
// why, and every file on this surface takes the same care.
import { availableReports } from "@/modules/reports/contract";

import { reportsAccess } from "./access";
import { RecentActivity } from "./recent-activity";
import { ReportDirectory } from "./report-directory";

export const metadata: Metadata = {
  title: "Reports",
  description: "This municipality's reports.",
};

/**
 * The reports index (PRD §29, §32, §33, §53, §63; tickets 54 and 127) — §53's reports,
 * and what has changed in this municipality's records.
 *
 * **This route was ticket 54's placeholder and is now the real index; the panel was
 * absorbed rather than replaced.** Ticket 54 built one flag-gated panel here to
 * demonstrate that a capability a municipality does not have is *absent*
 * rather than broken, and `tests/e2e/feature-flag-gating.spec.ts` proves that
 * in a browser against this address. Deleting the panel would have left that
 * spec without a gated subject on this route, so it stays — as a section
 * below the reports, gated exactly as it was.
 *
 * **What changed is what the capability decides.** While the panel was the
 * only thing here, `advanced_reports` decided whether the page existed at all
 * and a municipality without it got a 404. §53's core reports need no
 * capability — they restate figures §48's dashboard already shows — so the
 * index now exists for every tenant, and the flag decides which *sections* are
 * on it: the advanced reports, and the panel. A capability the municipality
 * does not have is still absent rather than disabled — no heading, no markup,
 * nothing saying "ask your administrator to enable reports" (§33, §63) — and
 * `src/app/reports/access.ts` argues the shift where the decision is made. A
 * report page one tier down still 404s when its own tier is not available.
 *
 * **The classification is not this page's.** Which reports a reader is offered
 * is `availableReports`' answer over `@/modules/reports/contract`'s declared
 * tiers, so a report added later is listed here by being classified there
 * rather than by somebody remembering this file.
 *
 * The page queries nothing of its own: the panel reads `/api/audit-logs` as
 * the signed-in user, so the §21.3 permission and the gate governing that
 * endpoint govern it here too, and there is no privileged internal path beside
 * it (ADR-0001's amendment). Hiding a section is a UX decision; the route
 * handler is the enforcement (CODING_STANDARDS 1.6), and
 * `tests/integration/feature-flag-gating.test.ts` proves it refuses without
 * this page's involvement.
 */
export default async function ReportsPage() {
  const access = await reportsAccess();

  if (access === null) {
    // Uncaught in the render path, so `src/app/not-found.tsx` renders and the
    // response carries a 404. Which municipality decided it is in the log, not
    // on the page.
    notFound();
  }

  if (!access.mayRead) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read this municipality's reports. Ask a municipal administrator if you need to."
      />
    );
  }

  const reports = availableReports({ advanced: access.advanced });

  /*
    The panel's read, awaited here rather than inside a nested component, so
    the page stays one async function of the request: every other section is
    rendered from what this function already knows, and a reader of it can see
    in one place what is fetched and what is not.

    `null` when there is no panel, and the read is then never made — not
    because the endpoint would answer (it refuses independently,
    CODING_STANDARDS 1.6) but because a page that read first and hid afterwards
    would be one refactor away from rendering what it read.

    `no-store`, unlike the branding page's read: ADR-0004's key is the tenant
    and the actor's scope, and the capability's on-ness is not part of it, so
    an entry written while the flag was on would outlive the write that turned
    it off and keep answering a section that no longer exists.
  */
  const activity =
    access.advanced && access.mayReadHistory
      ? await serverApiFetch<{ entries: AuditEntryPayload[] }>(
          `/api/audit-logs?limit=${access.recentActivityLimit}`,
          { cache: "no-store", tags: ["audit"] },
        )
      : null;

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Reports</h1>
        <p className="text-muted-foreground">
          {/*
            What the reader's reports cover is not spelled out here, and that
            is deliberate: a barangay user's figures are their own barangay's
            and a municipal one's are the municipality's, because every report
            is computed under the caller's resolved scope (§22.1, §61) — and
            each report says so on its own page, from the rows it was answered
            with rather than from a sentence that would have to guess.
          */}
          Standard reports on this municipality&apos;s register. Each one covers
          the records you can reach.
        </p>
      </header>

      <ReportDirectory reports={reports} />

      {/*
        Ticket 54's panel, now a section of the index. `activity` is `null`
        when there is no panel here at all, and that is two different questions
        collapsed deliberately: `advanced` is whether this municipality has the
        capability (§33), and `mayReadHistory` is whether this actor may read
        §37's trail (§21.3). A municipal employee without `org:audit:read`
        meets the reports and no panel, which is the same absence a
        municipality without the capability meets — nothing is greyed out and
        no markup for it is sent (§63).
      */}
      {activity === null ? null : activity.ok ? (
        <RecentActivity
          entries={activity.data.entries}
          limit={access.recentActivityLimit}
        />
      ) : (
        <ApiErrorAlert error={activity.error} />
      )}
    </main>
  );
}
