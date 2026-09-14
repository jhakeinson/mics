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
  PUROK_POPULATION_DESCRIPTION,
  PUROK_POPULATION_PROBE,
  PUROK_POPULATION_SKELETON_ROWS,
  PUROK_POPULATION_TITLE,
  PurokPopulationWidget,
} from "./purok-population";
import { PurokPopulationSkeleton } from "./purok-population-chart";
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

/**
 * The page's own description, which names whose register it is (§48, §49;
 * ticket 122).
 *
 * `generateMetadata` rather than a static `metadata`, because one page now
 * serves two compositions and "This municipality's register" is what a barangay
 * employee's dashboard is *not* — the description and the sentence under the
 * heading would otherwise disagree about the page they are both on.
 *
 * **It costs no second resolution.** `resolveRequestContext` is memoized for
 * the request (ADR-0002), and this function runs in the same request as the
 * render below, which asks the same accessor — so getting the possessive right
 * is a cache hit rather than a session read in front of every navigation.
 *
 * A municipality with no dashboard falls back to the neutral sentence and is
 * never read: the render answers 404 and `src/app/not-found.tsx` carries its
 * own metadata. Stated rather than thrown, because a `notFound()` here would
 * decide the response before the page had a chance to.
 */
export async function generateMetadata(): Promise<Metadata> {
  const access = await dashboardAccess();

  return {
    title: "Dashboard",
    description:
      access?.scopedToOneBarangay === true
        ? BARANGAY_SUBTITLE
        : MUNICIPALITY_SUBTITLE,
  };
}

/**
 * Whose register the figures are about, in the reader's own words — the one
 * sentence that differs between §48's dashboard and §49's (ticket 122).
 *
 * Declared once and rendered twice, by `generateMetadata` above and by the
 * header below, so the description a browser tab carries and the sentence a
 * reader sees cannot drift apart.
 */
const BARANGAY_SUBTITLE = "Your barangay's register, in figures.";
const MUNICIPALITY_SUBTITLE = "Your municipality's register, in figures.";

/**
 * §48's and §49's dashboard (PRD §22.1, §33, §48, §49, §63, §77, §85;
 * ADR-0001, ADR-0013; tickets 116 and 122) — the first number a mayor asks
 * for, and the seam the rest of Phase 9 composes.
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
 *
 * ## §49's barangay dashboard is this page, composed at a different scope
 *
 * **There is one dashboard, and no second implementation of anything** (ticket 122).
 * A barangay employee lands here and reads their barangay's total, its age
 * groups, its three distributions, its new registrations and recently updated
 * records, its archive and its potential duplicates — nine figures, and not one
 * of them a query or a component written twice. Nothing below was changed to
 * make that true: every aggregate is computed under the caller's scope by
 * `actorScoped` before a count is taken, so the widget that renders a
 * municipality's total is the widget that renders a barangay's and is told
 * nothing about which (`src/modules/dashboard/repository.ts`). A widget that
 * had to know which dashboard it was on would have the seam in the wrong place.
 *
 * **There is no barangay selector, because there is nothing to select.** The
 * scope comes from the resolved request context, never from the request: a
 * barangay id in a query string, a body or an `x-mics-*` header is untrusted
 * input, and a barangay reader's figures are their barangay's however the
 * request is shaped (§14, §80, CODING_STANDARDS 1.1, 1.2). The one shape this
 * file offers a reader is `?fail=`, which selects a *widget* to throw and
 * reaches no predicate.
 *
 * **No small-cell suppression, deliberately, and its absence is a decision
 * rather than an oversight.** A barangay of forty residents publishes counts
 * that a larger unit's would hide inside, and none of them discloses anything
 * to this reader: the figure is a fact about exactly the rows §50's list opens
 * for the same account, one click away, with names on them. What makes that
 * hold is that a figure is computed *under* the caller's scope rather than
 * computed widely and narrowed afterwards — so there is no aggregate here that
 * is a side channel onto rows its reader could not already read, and nothing
 * for a threshold to protect. A municipal reader's figures are equally
 * unsuppressed for the same reason, and the two agree: the municipality's
 * totals are the sum of its barangays'
 * (`tests/integration/dashboard-barangay-scope.test.ts`).
 *
 * **Two widgets are left off, and both are figures *about* the barangays**
 * rather than about residents. §48's "Population by barangay" is the ticket's
 * own worked case: a distribution over the one unit a barangay reader's scope
 * reaches is a single bar carrying the number already printed at the top of the
 * page. "Active barangays" is the same shape one step smaller — a coverage
 * count over a roster of one, which can only ever answer that the reader's own
 * barangay is the one they are working in. Neither is withheld: both endpoints
 * answer this caller, scoped, and `/api/dashboard/residents-by-barangay` is
 * what §50's per-barangay link is built from. They are simply not figures, for
 * this reader, and a card is a claim that something is worth looking at.
 *
 * Their two `?fail=` probes are therefore inert for a barangay reader, which is
 * the right reading rather than a gap: the probe names a slot on the page, and
 * a slot this composition does not render has nothing to make throw. Both
 * failure-isolation specs read as a municipal administrator, where all eleven
 * slots exist.
 *
 * **One widget is the barangay dashboard's alone, and it is a swap for one of
 * those two rather than an addition** (ticket 123). §48's "Population by barangay"
 * divides a municipality into its units; §49's "Population by purok" divides a
 * barangay into its own, which is the level a captain distributes aid and
 * schedules a clean-up at. So the branch below hands a barangay reader that
 * card in the slot the barangay chart would have taken, and the two
 * compositions stay the same length.
 *
 * It is the first widget that is *not* the same figure at two scopes, and the
 * reason is about the data rather than about the reader: a purok is free text
 * below the barangay (§39) and nothing makes it unique, so every barangay in a
 * municipality has a `Purok 1` and a municipality-wide fold would report one
 * bar over thirty different places. A false figure, not a coarse one — which is
 * why `/api/dashboard/residents-by-purok` refuses a municipality-wide caller
 * outright rather than leaving it to this composition (§63,
 * CODING_STANDARDS 1.6). Its probe is inert for a municipal reader for the same
 * reason the two above are inert for a barangay one.
 *
 * Its entries carry no links, unlike every other distribution here: §50's list
 * has no purok filter and this phase adds none, so there is nothing to link at
 * (`./purok-population.tsx`).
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
          {/*
            A barangay employee's figures are their barangay's — the aggregate
            said so long before this sentence did — and copy promising them
            their municipality's would be the page describing rows it is not
            showing (§49; ticket 122). The second half is true of both, so it is
            outside the branch rather than written twice.
          */}
          {access.scopedToOneBarangay ? BARANGAY_SUBTITLE : MUNICIPALITY_SUBTITLE} Each
          one opens the records it counts.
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

        {/*
          The two figures that are about the *barangays* rather than about
          residents, and the only ones §49's dashboard leaves out (ticket 122). For a
          reader whose scope is one barangay, the distribution is a single bar
          repeating the total above it and the coverage count is a roster of
          one — so neither is a figure, and a card is a claim that something is
          worth looking at. Absent rather than rendered empty, for §63's reason
          and ticket 121's: no card, no heading and no skeleton is sent.

          Withheld here and not by the widgets, which are told nothing and would
          render a barangay reader's scoped answer perfectly well; and not by
          the endpoints either, which answer this caller — `/api/dashboard/
          residents-by-barangay` is what a per-barangay link is built from. The
          page's docstring argues it at length.
        */}
        {access.scopedToOneBarangay ? (
          /*
            The figure that takes their place, and the reason the branch is a
            swap rather than a subtraction (ticket 123). §48's chart divides a
            municipality into its barangays; §49's divides a barangay into its
            puroks — the same question one level down, at the unit a captain
            actually plans at. It takes the width for the same reason the
            barangay chart does: it is a row per purok rather than a number.

            Only here, and not on the municipality's dashboard, because a purok
            name is unique only inside a barangay — every barangay has a
            `Purok 1`, so a municipality-wide fold would be one bar over thirty
            different places. That is a false figure rather than a coarse one,
            which is why the endpoint refuses a municipality-wide caller outright
            instead of leaving it to this composition (§63,
            CODING_STANDARDS 1.6; `src/app/api/dashboard/authorize.ts`).
          */
          <DashboardWidget
            title={PUROK_POPULATION_TITLE}
            description={PUROK_POPULATION_DESCRIPTION}
            className="sm:col-span-2 lg:col-span-3"
            failing={fail === PUROK_POPULATION_PROBE}
            fallback={
              <PurokPopulationSkeleton rows={PUROK_POPULATION_SKELETON_ROWS} />
            }
          >
            <PurokPopulationWidget />
          </DashboardWidget>
        ) : (
          <>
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
          </>
        )}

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
