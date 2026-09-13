import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { FailureState } from "@/components/failure/failure-state";
import { AGE_GROUPS } from "@/modules/residents/classification";
import { CIVIL_STATUSES, RESIDENT_SEXES } from "@/modules/residents/contract";

import { dashboardAccess } from "./access";
import {
  ACTIVE_BARANGAYS_DESCRIPTION,
  ACTIVE_BARANGAYS_PROBE,
  ACTIVE_BARANGAYS_TITLE,
  ActiveBarangaysWidget,
} from "./active-barangays";
import {
  AGE_GROUPS_DESCRIPTION,
  AGE_GROUPS_PROBE,
  AGE_GROUPS_TITLE,
  AgeGroupsWidget,
} from "./age-groups";
import {
  BARANGAY_POPULATION_DESCRIPTION,
  BARANGAY_POPULATION_PROBE,
  BARANGAY_POPULATION_TITLE,
  BarangayPopulationWidget,
} from "./barangay-population";
import {
  AGE_GROUP_DISTRIBUTION_DESCRIPTION,
  AGE_GROUP_DISTRIBUTION_PROBE,
  AGE_GROUP_DISTRIBUTION_TITLE,
  AgeGroupDistributionWidget,
  CIVIL_STATUS_DISTRIBUTION_DESCRIPTION,
  CIVIL_STATUS_DISTRIBUTION_PROBE,
  CIVIL_STATUS_DISTRIBUTION_TITLE,
  CivilStatusDistributionWidget,
  SEX_DISTRIBUTION_DESCRIPTION,
  SEX_DISTRIBUTION_PROBE,
  SEX_DISTRIBUTION_TITLE,
  SexDistributionWidget,
} from "./distributions";
import {
  NEW_REGISTRATIONS_DESCRIPTION,
  NEW_REGISTRATIONS_PROBE,
  NEW_REGISTRATIONS_TITLE,
  NewRegistrationsWidget,
  RECENTLY_UPDATED_DESCRIPTION,
  RECENTLY_UPDATED_PROBE,
  RECENTLY_UPDATED_TITLE,
  RecentlyUpdatedWidget,
} from "./recent-activity";
import {
  ARCHIVED_RESIDENTS_DESCRIPTION,
  ARCHIVED_RESIDENTS_PROBE,
  ARCHIVED_RESIDENTS_TITLE,
  ArchivedResidentsWidget,
} from "./archived-residents";
import {
  POTENTIAL_DUPLICATES_DESCRIPTION,
  POTENTIAL_DUPLICATES_PROBE,
  POTENTIAL_DUPLICATES_TITLE,
  PotentialDuplicatesWidget,
} from "./potential-duplicates";
import {
  TOTAL_RESIDENTS_DESCRIPTION,
  TOTAL_RESIDENTS_PROBE,
  TOTAL_RESIDENTS_TITLE,
  TotalResidentsWidget,
} from "./total-residents";
import { DistributionSkeleton } from "./distribution-chart";
import { DashboardWidget } from "./widget";
import { WidgetBreakdownSkeleton } from "./widget-frame";

export const metadata: Metadata = {
  title: "Dashboard",
  description: "This municipality's register, in figures.",
};

/**
 * §48's municipality dashboard (PRD §33, §48, §63, §77, §85; ADR-0001,
 * ADR-0013; ticket 116) — the first number a mayor asks for, and the seam the
 * rest of Phase 9 composes.
 *
 * **A municipality without `dashboard` has no dashboard.** The 404 is what a
 * URL naming a page that does not exist answers, so a capability the platform
 * has not rolled out to this tenant reads as one that was never there rather
 * than as an empty page or a greyed-out card (§33, §63, `./access.ts`). The
 * gate is asked before the permission here and after it in the route handlers,
 * and both orders are deliberate — that file says why.
 *
 * **A widget may carry a capability of its own, and one does** (ticket 121).
 * §48's potential duplicates is gated on `duplicate_detection`, because a
 * municipality that has not adopted detection raises no candidates and a zero
 * would read as *no duplicates* rather than *not looking*; with the flag off
 * the card is not rendered at all. §48's archived records carries no flag,
 * because every tenant archives and a switch that is on everywhere is one
 * nobody will ever throw — so the two widgets are gated differently, and no new
 * key was added to the registry for either.
 *
 * **The page composes widgets and resolves nothing.** It has no `await` on a
 * figure and no data of its own: each `DashboardWidget` holds an async server
 * component with its own suspense boundary and its own error state, so the
 * header and the grid reach the browser immediately and every card settles on
 * its own. That is what "one slow or failing metric cannot take the page down"
 * buys, and it is why this file grows by a `<DashboardWidget>` per ticket
 * rather than by another `Promise.all`.
 *
 * **The permission is answered once, for the page**, because an actor who holds
 * neither half of §21.3's pairing would otherwise be shown nine cards whose
 * every read is a 403. A refusal *within* the capability is not hidden: a
 * member of this municipality already knows it exists, so telling them their
 * account cannot read its figures discloses nothing (CODING_STANDARDS 7.2), and
 * it is a more useful answer than nine identical error cards.
 */
export default async function DashboardPage({ searchParams }: PageProps<"/dashboard">) {
  const [access, params] = await Promise.all([dashboardAccess(), searchParams]);

  if (access === null) {
    // Uncaught in the render path, so `src/app/not-found.tsx` renders and the
    // response carries a 404. Which municipality and which flag decided it are
    // in the log, not on the page.
    notFound();
  }

  if (!access.mayRead) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read this municipality's figures. Ask a municipal administrator if you need to."
      />
    );
  }

  /*
    §48's counterpart to `/diagnostics?fail=render`, and the same deliberate
    exception to CODING_STANDARDS 2.1: the named widget's slot throws and every
    other one renders, which is the claim `tests/e2e/dashboard.spec.ts` makes in
    a browser and cannot make any other way. Only an exact widget key does
    anything — an unrecognised value, and the absent one, are ignored rather
    than rejected, so the ordinary address is unaffected.

    Compared here and thrown *there*: a throw in this function would unwind the
    page into `src/app/error.tsx` and prove the opposite of what it is for. The
    throw has to happen inside a widget's own boundary, which is why `failing`
    is a property of the slot (`./widget.tsx`) and why no widget component
    carries probe code of its own.
  */
  const { fail } = params;

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Dashboard</h1>
        <p className="text-muted-foreground">
          Your municipality&apos;s register, in figures. Each one opens the records it
          counts.
        </p>
      </header>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <DashboardWidget
          title={TOTAL_RESIDENTS_TITLE}
          description={TOTAL_RESIDENTS_DESCRIPTION}
          failing={fail === TOTAL_RESIDENTS_PROBE}
        >
          <TotalResidentsWidget />
        </DashboardWidget>

        <DashboardWidget
          title={AGE_GROUPS_TITLE}
          description={AGE_GROUPS_DESCRIPTION}
          failing={fail === AGE_GROUPS_PROBE}
          // Three rows rather than one number, so the card does not change
          // height when its figures arrive.
          fallback={<WidgetBreakdownSkeleton rows={AGE_GROUPS.length} />}
        >
          <AgeGroupsWidget />
        </DashboardWidget>

        <DashboardWidget
          title={ACTIVE_BARANGAYS_TITLE}
          description={ACTIVE_BARANGAYS_DESCRIPTION}
          failing={fail === ACTIVE_BARANGAYS_PROBE}
        >
          <ActiveBarangaysWidget />
        </DashboardWidget>

        {/*
          The distribution is a row per barangay rather than a number, so it
          takes the width the grid has. The span is the *page's* decision and
          arrives as a prop: a widget that chose its own would be one that knew
          what it was rendered beside (`./widget.tsx`).
        */}
        <DashboardWidget
          title={BARANGAY_POPULATION_TITLE}
          description={BARANGAY_POPULATION_DESCRIPTION}
          className="sm:col-span-2 lg:col-span-3"
          failing={fail === BARANGAY_POPULATION_PROBE}
        >
          <BarangayPopulationWidget />
        </DashboardWidget>

        {/*
          §49's three demographic distributions (ticket 119). Each takes one
          column rather than the width: every one of them has a handful of bars
          fixed by §39 and §40, so the three read side by side on a wide screen
          and stack on a narrow one.

          The age-group chart sits *in addition* to the age-group cards above
          and reads the same endpoint they read, so §48's counts and §49's chart
          are one aggregate and cannot drift apart (`./distributions.tsx`).
        */}
        <DashboardWidget
          title={AGE_GROUP_DISTRIBUTION_TITLE}
          description={AGE_GROUP_DISTRIBUTION_DESCRIPTION}
          failing={fail === AGE_GROUP_DISTRIBUTION_PROBE}
          fallback={<DistributionSkeleton rows={AGE_GROUPS.length} />}
        >
          <AgeGroupDistributionWidget />
        </DashboardWidget>

        <DashboardWidget
          title={SEX_DISTRIBUTION_TITLE}
          description={SEX_DISTRIBUTION_DESCRIPTION}
          failing={fail === SEX_DISTRIBUTION_PROBE}
          fallback={<DistributionSkeleton rows={RESIDENT_SEXES.length} />}
        >
          <SexDistributionWidget />
        </DashboardWidget>

        <DashboardWidget
          title={CIVIL_STATUS_DISTRIBUTION_TITLE}
          description={CIVIL_STATUS_DISTRIBUTION_DESCRIPTION}
          failing={fail === CIVIL_STATUS_DISTRIBUTION_PROBE}
          fallback={<DistributionSkeleton rows={CIVIL_STATUSES.length} />}
        >
          <CivilStatusDistributionWidget />
        </DashboardWidget>

        {/*
          §48's two activity figures (ticket 120). Deliberately *not* presented as a
          share of the total beside them: a resident registered and then
          corrected inside the window is counted by both, so the three numbers
          do not partition anything and none is a percentage of another
          (`./recent-activity.tsx`).
        */}
        <DashboardWidget
          title={NEW_REGISTRATIONS_TITLE}
          description={NEW_REGISTRATIONS_DESCRIPTION}
          failing={fail === NEW_REGISTRATIONS_PROBE}
        >
          <NewRegistrationsWidget />
        </DashboardWidget>

        <DashboardWidget
          title={RECENTLY_UPDATED_TITLE}
          description={RECENTLY_UPDATED_DESCRIPTION}
          failing={fail === RECENTLY_UPDATED_PROBE}
        >
          <RecentlyUpdatedWidget />
        </DashboardWidget>

        <DashboardWidget
          title={ARCHIVED_RESIDENTS_TITLE}
          description={ARCHIVED_RESIDENTS_DESCRIPTION}
          failing={fail === ARCHIVED_RESIDENTS_PROBE}
        >
          <ArchivedResidentsWidget />
        </DashboardWidget>

        {/*
          Absent rather than empty, and absent *here* rather than inside the
          widget: a municipality without `duplicate_detection` raises no
          candidates, so a figure would be a permanent zero reading as "no
          duplicates" instead of "not looking" (§33, §63, `./access.ts`). No
          card, no heading and no skeleton are sent — a widget that rendered
          its own absence would already have sent the frame around it, which
          is the state §63 rules out.

          The flag grants nothing: `/api/dashboard/potential-duplicates`
          requires §21.3's two keys on its own account and refuses a caller
          without them whether or not this branch was taken
          (CODING_STANDARDS 1.5, 1.6).
        */}
        {access.hasDuplicateDetection ? (
          <DashboardWidget
            title={POTENTIAL_DUPLICATES_TITLE}
            description={POTENTIAL_DUPLICATES_DESCRIPTION}
            failing={fail === POTENTIAL_DUPLICATES_PROBE}
          >
            <PotentialDuplicatesWidget />
          </DashboardWidget>
        ) : null}
      </div>
    </main>
  );
}
