"use client";

import { Bar, BarChart, XAxis, YAxis } from "recharts";

import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { buildChartConfig } from "@/lib/charts/chart-config";

/**
 * §49's bars for a distribution over a **closed** value set — §40's age groups,
 * §39's sexes, §39's civil statuses (PRD §39, §40, §48, §49, §77; ADR-0025;
 * tickets 115, 117 and 119).
 *
 * **One component for all three, because they are one shape.** Each is a count
 * per declared value over a tuple known at compile time, so there is nothing to
 * parameterise but the data: the segments arrive already labelled, already
 * ordered and already carrying their addresses, and this draws them. Three
 * near-identical chart files would be three places for the palette, the sizing
 * and the accessibility arrangement to drift.
 *
 * **Separate from `./barangay-population-chart.tsx`, which looks similar and is
 * not the same chart.** That one draws an *open* set — a row per barangay, tens
 * of them and up to two hundred in the largest city — so its height is a
 * function of the data, its card is a scroll region, and its axis has to fit
 * arbitrary administrator-entered names. These three have two, three and six
 * bars, fixed by §39 and §40, and fit a single grid cell without scrolling.
 * Merging them would mean one component whose sizing policy is a parameter,
 * which is a worse seam than two components with one sentence each explaining
 * the split.
 *
 * **The config comes from the shared builder and names a token, not a colour.**
 * `buildChartConfig` is the only producer of a `ChartConfig` and the only thing
 * that can mint the branded reference its `color` requires, so the palette is
 * the platform's `--chart-1` and cannot be the municipality's (ADR-0025,
 * `@/lib/charts/chart-config`).
 *
 * **One token across every bar and across all three charts, deliberately.** The
 * category is already encoded by the axis label, so colouring each bar
 * differently would spend the palette on a distinction the chart has already
 * made — and would make `--chart-3` mean *senior citizens* on one card and
 * *widowed* on the next, which is the reading a shared categorical palette is
 * supposed to prevent. A bar here means one thing on every card: a count of
 * residents.
 *
 * **The chart draws the bars and carries none of the links.** A
 * `ResponsiveContainer` measures the DOM before recharts emits any geometry, so
 * the server renders this to an empty wrapper and the SVG appears only once a
 * browser has laid it out — an anchor inside it would be absent from the
 * document the server sent. The segments' links are server-rendered list items
 * beside the chart (`./distributions.tsx`), and that list doubles as the
 * chart's accessible equivalent.
 *
 * `"use client"`, because recharts measures and renders in the browser. It
 * takes plain data: the widget that fetched the aggregate stays a server
 * component and the segments cross the boundary as JSON.
 */

/**
 * One segment of a distribution: a declared value, what a person calls it, how
 * many hold it, and the list that shows them.
 *
 * **`label` and not the value itself on screen.** `WIDOWED` is the column's
 * vocabulary; "Widowed" is the registry's, and it is resolved on the server
 * from `src/app/residents/labels.ts` so this card and the list it opens call
 * the value the same thing (CODING_STANDARDS 9.3).
 *
 * **`href` is here although the chart does not use it**, for the reason
 * `BarangayPopulationEntry` carries one: a segment *is* its figure and its
 * address together, and splitting the shape in two would let a chart be drawn
 * from segments whose links were computed from something else. The server half
 * renders the anchors; see the note above on why they cannot live in the SVG.
 *
 * Declared here rather than beside the widgets that build it, because it is
 * this component's input and those files import this one — the other direction
 * would be a cycle.
 */
export type DistributionSegment = {
  /** The declared value, e.g. `"WIDOWED"` — this segment's React key. */
  readonly key: string;
  /** What a person reads on the axis, from the registry's own vocabulary. */
  readonly label: string;
  readonly total: number;
  /** §50's list filtered to this value, from the pure mapping module. */
  readonly href: string;
};

/**
 * The one series, and the one token it may name.
 *
 * Built at module scope because it is a constant: the builder validates the key
 * and the token once, at import, rather than on every render — and a config
 * assembled per render would be a new object identity for recharts to diff
 * against for no gain.
 */
const RESIDENTS = buildChartConfig([
  { key: "total", label: "Residents", token: "--chart-1" },
]);

/**
 * How tall one bar's row is, and the padding around the plot.
 *
 * A function of the number of segments rather than a fixed aspect ratio, so two
 * bars and six bars are drawn at the same thickness and the sex card does not
 * render two enormous stripes to fill a video aspect. Every value set here is
 * small and closed, so the tallest this produces is six rows.
 */
const ROW_HEIGHT = 32;
const PLOT_PADDING = 12;

/**
 * How tall the plot is for a given number of bars.
 *
 * A function rather than the expression written at both call sites, because the
 * suspense fallback has to be exactly this tall: a skeleton shaped like the
 * list alone would let the card grow by the height of the chart the moment the
 * counts arrived, which is the reflow every other widget's fallback is shaped
 * to avoid (`./widget-frame.tsx`).
 */
function plotHeight(bars: number): number {
  return bars * ROW_HEIGHT + PLOT_PADDING * 2;
}

/** Room for the longest label the axis writes out — §40's "Senior citizens". */
const LABEL_AXIS_WIDTH = 112;

export function DistributionChart({
  segments,
}: {
  readonly segments: DistributionSegment[];
}) {
  return (
    <ChartContainer
      config={RESIDENTS}
      className="aspect-auto w-full"
      style={{ height: plotHeight(segments.length) }}
    >
      <BarChart
        accessibilityLayer
        layout="vertical"
        // Horizontal bars, so a label reads left to right at any length: §39's
        // "Separated" and §40's "Senior citizens" would need rotating under a
        // vertical bar, and a card this narrow has no room for that.
        data={segments}
        margin={{ top: PLOT_PADDING, right: PLOT_PADDING, bottom: 0, left: 0 }}
      >
        {/*
          The value axis is hidden rather than absent: recharts needs it to
          scale the bars, and every number is written beside its label in the
          list below.
        */}
        <XAxis type="number" dataKey="total" hide />
        <YAxis
          type="category"
          dataKey="label"
          width={LABEL_AXIS_WIDTH}
          tickLine={false}
          axisLine={false}
        />
        <ChartTooltip content={<ChartTooltipContent />} />
        {/*
          `var(--color-total)` is the custom property `ChartStyle` declared from
          the config above — so the bar resolves to `--chart-1` through the
          builder, and never to a value written at this call site.
        */}
        <Bar dataKey="total" fill="var(--color-total)" radius={4} />
      </BarChart>
    </ChartContainer>
  );
}

/**
 * What a distribution's card holds while its counts are still being taken.
 *
 * The plot at the height it will settle at, and one row per segment beneath it
 * — so the card is the size it will be and the grid does not reflow as each of
 * the three settles. The number of rows is the caller's, because only the
 * caller knows how many values its domain declares.
 *
 * It lives here, beside the chart, so the height is `plotHeight`'s and not a
 * second guess at it: a fallback whose block was written to a number would stop
 * matching the first time a bar changed thickness. That it is exported from a
 * `"use client"` module is immaterial — it renders plain elements, and a server
 * component may render a client component.
 */
export function DistributionSkeleton({ rows }: { readonly rows: number }) {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="w-full" style={{ height: plotHeight(rows) }} />

      <div className="flex flex-col gap-3">
        {Array.from({ length: rows }, (_unused, row) => (
          <div key={row} className="flex items-baseline justify-between gap-4 py-2">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-12" />
          </div>
        ))}
      </div>
    </div>
  );
}
