import Link from "next/link";

import type { DashboardDistributionPayload } from "@/app/api/dashboard/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";

import {
  BarangayPopulationChart,
  type BarangayPopulationEntry,
} from "./barangay-population-chart";
import { barangayResidentsHref } from "./metric-links";

/**
 * §48's distribution: how the register is spread across the barangays (PRD §48,
 * §50, §52, §85; ADR-0001, ADR-0004, ADR-0025; tickets 115 and 118).
 *
 * The heading and the sentence under it, declared beside the component that
 * fills the card, as every widget's are.
 */
export const BARANGAY_POPULATION_TITLE = "Population by barangay";

export const BARANGAY_POPULATION_DESCRIPTION =
  "Where the register's residents are. Every barangay appears, including those that have registered nobody.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const BARANGAY_POPULATION_PROBE = "barangay-population";

/**
 * The distribution, as a chart and as a list of links.
 *
 * **Two renderings of one aggregate, and neither is decoration.** The bars are
 * how a consolidator sees the shape of a municipality at a glance; the list is
 * how they act on it — every entry is an anchor onto §50's list filtered to
 * that barangay, and its figure is the total that list will answer with. The
 * list is also the chart's accessible equivalent, which is what a bar chart
 * needs in any case, and it is the only half that exists in the document the
 * server sent: a `ResponsiveContainer` measures the DOM before recharts draws
 * anything, so an anchor placed inside the SVG would not be there for a reader
 * without JavaScript to follow (`./barangay-population-chart.tsx`).
 *
 * **Links and not click handlers** (§50.1, CODING_STANDARDS 6.5): the filtered
 * list *is* an address, so an entry can be middle-clicked, copied and shared,
 * and "clicking the bar lands on those residents" is one `href` a pure module
 * computed rather than a router call in an event.
 *
 * **A barangay with no residents is listed, at zero.** The repository drives
 * the aggregate from `barangays` with a `LEFT JOIN` for exactly that reason,
 * and this component does nothing to filter it back out: the unit that has
 * registered nobody is the one a consolidator is looking for, and its link
 * opens the empty list that proves it.
 *
 * **It queries nothing of its own** and reads its endpoint as the signed-in
 * user, so the §21.3 permission, the §22.1 scope and the §33 gate on that
 * handler govern this card too (ADR-0001's amendment). Cached and tagged
 * `dashboard`, as every widget's read is (ADR-0004, ticket 113) — the entries move
 * when a resident is registered, archived, restored or merged, and when a
 * barangay is added.
 *
 * An empty answer renders a sentence rather than an empty chart: a card showing
 * nothing is indistinguishable from one that failed. It is phrased about what
 * is *in view* and not about the municipality, because the aggregate is
 * scope-shaped — a reader whose scope reaches no barangay row is not being told
 * anything about the tenant, and must not be (§15, CODING_STANDARDS 7.2).
 *
 * **The card scrolls rather than growing without bound.** Every barangay is on
 * it — no truncation, because the entry a consolidator wants is as likely to be
 * at the bottom as the top — and the largest Philippine city has under two
 * hundred, which is a chart taller than any screen. So the roster is a scroll
 * region and the dashboard below it stays reachable.
 */
export async function BarangayPopulationWidget() {
  const result = await serverApiFetch<DashboardDistributionPayload>(
    "/api/dashboard/residents-by-barangay",
    { tags: ["dashboard"] },
  );

  if (!result.ok) {
    return <ApiErrorAlert error={result.error} />;
  }

  const entries: BarangayPopulationEntry[] = result.data.entries.map((entry) => ({
    ...entry,
    href: barangayResidentsHref(entry.barangayId),
  }));

  if (entries.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No barangays are in view, so there is nothing to distribute.
      </p>
    );
  }

  return (
    <div className="flex max-h-[32rem] flex-col gap-4 overflow-y-auto">
      <BarangayPopulationChart entries={entries} />

      {/*
        The same entries, in the same order, as the links the chart cannot
        carry. `aria-label` rather than a visible heading: the card's own title
        already names the figure, and a second heading inside it would read as a
        separate section.
      */}
      <ul
        aria-label={BARANGAY_POPULATION_TITLE}
        className="flex flex-col divide-y divide-border text-sm"
      >
        {entries.map((entry) => (
          <li key={entry.barangayId}>
            <Link
              href={entry.href}
              className="flex items-baseline justify-between gap-4 rounded-sm py-2 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <span>{entry.name}</span>
              <span className="font-medium tabular-nums">
                {new Intl.NumberFormat().format(entry.total)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
