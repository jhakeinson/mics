import Link from "next/link";

import type {
  DashboardAgeGroupsPayload,
  DashboardBreakdownPayload,
  DashboardCivilStatusPayload,
  DashboardSexPayload,
} from "@/app/api/dashboard/payload";
import {
  AGE_GROUP_PLURAL_LABELS,
  CIVIL_STATUS_LABELS,
  SEX_LABELS,
} from "@/app/residents/labels";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { AGE_GROUPS } from "@/modules/residents/classification";
import { CIVIL_STATUSES, RESIDENT_SEXES } from "@/modules/residents/contract";

import {
  DistributionChart,
  type DistributionSegment,
} from "./distribution-chart";
import {
  ageGroupHref,
  civilStatusResidentsHref,
  sexResidentsHref,
} from "./metric-links";

/**
 * §49's three demographic distributions: population by age group, by sex and by
 * civil status (PRD §39, §40, §48, §49, §50, §52, §85; ADR-0001, ADR-0004,
 * ADR-0020, ADR-0025; tickets 115, 116, 117 and 119).
 *
 * Three widgets in one file, as ticket 120's two activity figures are: they are one
 * ticket's answer to one question — *how does this register divide?* — and they
 * share the shaping below rather than each carrying a copy of it.
 *
 * **Every declared value is drawn, at zero when nobody holds it.** That is the
 * acceptance criterion and it is bought twice over: the endpoint's payload is a
 * record keyed by the whole of the domain's tuple (the repository folds the
 * `GROUP BY` onto it), and `segmentsOf` below *walks that tuple* rather than
 * the payload's own keys. So a value nobody holds is a bar at zero with a link
 * that opens the empty list proving it — and a reader can tell *nobody here is
 * widowed* from *nobody recorded it*, which a missing segment says neither of.
 *
 * **The order is the domain's, and nothing here re-sorts by size.** §40's
 * groups are ordinal — minors, adults, senior citizens — and re-ordering them
 * by population would put a reader's eye somewhere different on every
 * municipality and would make this chart disagree with the age-group *cards*
 * beside it. §39's two value sets are likewise the order the registration form
 * offers them in, so the chart and the form read the same way down. This is the
 * distinction from ticket 118's barangay chart, which is largest-first because a
 * roster of tens of units has no domain order to keep.
 *
 * **None of the three queries anything of its own.** Each reads its endpoint as
 * the signed-in user, so the §21.3 permission, the §22.1 scope and the §33 gate
 * on that handler govern the card too (ADR-0001's amendment). Cached and tagged
 * `dashboard`, as every widget's read is (ADR-0004, ticket 113).
 *
 * **Each card is its own widget with its own suspense and error boundary**, so
 * a slow or failing distribution costs its own card and not the two beside it
 * (`./widget.tsx`).
 */

/**
 * §49's age-group chart, beside §48's age-group *cards* rather than instead of
 * them (PRD §48, §49; ticket 117).
 *
 * The description names the "Age groups" card rather than saying *above*: the
 * grid reflows at every breakpoint, and at none of them is that card the one
 * immediately before this — the full-width barangay distribution is. A sentence
 * that pointed at a position would point at the wrong card on every screen.
 *
 * **It reads the same endpoint the cards read and recomputes nothing.** §48
 * asks for the counts and §49 asks for the chart, and a reader gets both — from
 * one aggregate, because both widgets fetch `/api/dashboard/age-groups` and
 * that read is cached and deduplicated inside the request (`serverApiFetch`
 * sends a `force-cache` GET at one URL, ADR-0004's scope key included). So the
 * bars and the figures are one `GROUP BY` against one snapshot of one
 * municipality's thresholds, and there is no arrangement in which they disagree.
 *
 * A second endpoint answering "the same three numbers, for a chart" is exactly
 * what this avoids: it would be a second statement, a second resolution of §40's
 * basis and — across midnight or a threshold change — a second answer.
 */
export const AGE_GROUP_DISTRIBUTION_TITLE = "Population by age group";

export const AGE_GROUP_DISTRIBUTION_DESCRIPTION =
  "The Age groups card's own three figures, drawn. Each one opens the residents it counts.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const AGE_GROUP_DISTRIBUTION_PROBE = "age-group-distribution";

export async function AgeGroupDistributionWidget() {
  const result = await serverApiFetch<DashboardAgeGroupsPayload>(
    "/api/dashboard/age-groups",
    { tags: ["dashboard"] },
  );

  if (!result.ok) {
    return <ApiErrorAlert error={result.error} />;
  }

  return (
    <Distribution
      title={AGE_GROUP_DISTRIBUTION_TITLE}
      segments={segmentsOf(AGE_GROUPS, result.data, AGE_GROUP_PLURAL_LABELS, ageGroupHref)}
    />
  );
}

/**
 * §49's population by sex — §39's two values, always both (ticket 119).
 *
 * The description says what the figure excludes, because the number is
 * comparable with the total-residents card and a reader has to know the two
 * count the same rows.
 */
export const SEX_DISTRIBUTION_TITLE = "Population by sex";

export const SEX_DISTRIBUTION_DESCRIPTION =
  "How the register divides, excluding merged and archived records.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const SEX_DISTRIBUTION_PROBE = "sex-distribution";

export async function SexDistributionWidget() {
  const result = await serverApiFetch<DashboardSexPayload>(
    "/api/dashboard/residents-by-sex",
    { tags: ["dashboard"] },
  );

  if (!result.ok) {
    return <ApiErrorAlert error={result.error} />;
  }

  return (
    <Distribution
      title={SEX_DISTRIBUTION_TITLE}
      segments={segmentsOf(RESIDENT_SEXES, result.data, SEX_LABELS, sexResidentsHref)}
    />
  );
}

/**
 * §49's population by civil status — all six of §39's instruments (ticket 119).
 *
 * The six appear whatever the register holds, which matters more here than
 * anywhere else on the page: `SEPARATED`, `ANNULLED` and `DIVORCED` are rare in
 * a small municipality, so a chart drawn from the rows a `GROUP BY` returned
 * would routinely be three bars — and a reader could not tell that from a
 * registry where the question is never asked.
 */
export const CIVIL_STATUS_DISTRIBUTION_TITLE = "Population by civil status";

export const CIVIL_STATUS_DISTRIBUTION_DESCRIPTION =
  "Every status the registry records, including the ones nobody holds.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const CIVIL_STATUS_DISTRIBUTION_PROBE = "civil-status-distribution";

export async function CivilStatusDistributionWidget() {
  const result = await serverApiFetch<DashboardCivilStatusPayload>(
    "/api/dashboard/residents-by-civil-status",
    { tags: ["dashboard"] },
  );

  if (!result.ok) {
    return <ApiErrorAlert error={result.error} />;
  }

  return (
    <Distribution
      title={CIVIL_STATUS_DISTRIBUTION_TITLE}
      segments={segmentsOf(
        CIVIL_STATUSES,
        result.data,
        CIVIL_STATUS_LABELS,
        civilStatusResidentsHref,
      )}
    />
  );
}

/**
 * A payload's counts as the segments a chart and a list are drawn from — by
 * walking the *domain's* tuple, never the payload's keys.
 *
 * That direction is the whole of "every declared value appears". The payload is
 * already total over the same tuple, so walking its keys would produce the same
 * markup today; walking the tuple is what keeps producing it if an endpoint
 * ever answers with less, and what makes a value added to §39 or §40 a compile
 * error here — in the labels map and in the link — rather than a segment
 * silently missing from a chart.
 *
 * **The `?? 0` is that promise made good rather than defensive padding.** The
 * payload arrived as JSON, so its type is a claim about the endpoint and not a
 * guarantee about the bytes; a key the wire omitted would otherwise reach
 * `Intl.NumberFormat` as `undefined` and be drawn as `NaN`. Zero is the honest
 * reading — the segment is charted and its link opens the list that settles
 * it — and it is the same value the aggregate would have folded in.
 *
 * Generic over the value set rather than written three times, and every
 * argument is keyed by that same set: the counts, the labels and the address
 * writer all have to agree about which values exist, and the type is what says
 * so. A label or a link that did not cover the tuple would not compile.
 *
 * Pure, and takes no clock and no request: what it returns is a function of the
 * payload, so `tests/unit/dashboard-distributions.test.tsx` asserts on the
 * markup directly.
 */
function segmentsOf<Value extends string>(
  values: readonly Value[],
  payload: DashboardBreakdownPayload<Value>,
  labels: Readonly<Record<Value, string>>,
  href: (value: Value) => string,
): DistributionSegment[] {
  return values.map((value) => ({
    key: value,
    label: labels[value],
    total: payload.counts[value] ?? 0,
    href: href(value),
  }));
}

/**
 * A distribution, as a chart and as a list of links.
 *
 * **Two renderings of one aggregate, and neither is decoration.** The bars are
 * the shape of the register at a glance; the list is how a reader acts on it —
 * every row is an anchor onto §50's list filtered to that value, and its figure
 * is the total that list will answer with. The list is also the chart's
 * accessible equivalent, which a bar chart needs in any case, and it is the
 * only half present in the document the server sent: recharts measures the DOM
 * before it draws, so an anchor inside the SVG would be unfollowable without
 * JavaScript (`./distribution-chart.tsx`).
 *
 * **Links and not click handlers** (§50.1, CODING_STANDARDS 6.5): the filtered
 * list *is* an address, so a row can be middle-clicked, copied and shared.
 *
 * **A segment at zero is a link too.** "Nobody here is widowed" is a claim, and
 * the address is where a reader checks it — the list opens filtered and answers
 * with the empty state that proves the figure. Rendering the zero as plain text
 * would leave them nothing to verify it against.
 *
 * The same arrangement as ticket 118's barangay card, and deliberately not shared
 * with it: that one is a scroll region because its roster is unbounded, and
 * these three are two, three and six rows.
 */
function Distribution({
  title,
  segments,
}: {
  /** The card's own heading, reused as the list's accessible name. */
  readonly title: string;
  readonly segments: DistributionSegment[];
}) {
  return (
    <div className="flex flex-col gap-4">
      <DistributionChart segments={segments} />

      {/*
        The same segments, in the same order, as the links the chart cannot
        carry. `aria-label` rather than a visible heading: the card's own title
        already names the figure, and a second heading inside it would read as a
        separate section.
      */}
      <ul
        aria-label={title}
        className="flex flex-col divide-y divide-border text-sm"
      >
        {segments.map((segment) => (
          <li key={segment.key}>
            <Link
              href={segment.href}
              className="flex items-baseline justify-between gap-4 rounded-sm py-2 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <span>{segment.label}</span>
              <span className="font-medium tabular-nums">
                {new Intl.NumberFormat().format(segment.total)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
