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
 * §49's population-by-purok bars — the barangay dashboard's own distribution
 * (PRD §39, §49, §77; ADR-0025; tickets 115, 122 and 123).
 *
 * **A third chart file beside the two that look like it, and each split is one
 * sentence.** `./barangay-population-chart.tsx` draws an open set whose entries
 * are *rows* and carries a link per entry. `./distribution-chart.tsx` draws a
 * closed set of two to six declared values, sized to fit a grid cell without
 * scrolling, and carries a link per segment. This draws an open set of free-text
 * values and carries **no link at all** — which is ticket 123's decision rather than a
 * field not yet added, and the reason it is not a `href?: string` on one of the
 * other two: an optional link is a shape in which a chart can be drawn from
 * segments whose addresses were forgotten, and the two beside it rest on a
 * segment *being* its figure and its address together. Making the linklessness
 * a property of the type is what states the decision where a later reader is.
 *
 * **The config comes from the shared builder and names a token, not a colour.**
 * `buildChartConfig` is the only producer of a `ChartConfig` and the only thing
 * that can mint the branded reference its `color` requires, so the palette is
 * the platform's `--chart-1` and cannot be the municipality's (ADR-0025,
 * `@/lib/charts/chart-config`). One token across every bar, as the distributions
 * beside it: the category is already on the axis, and a bar here means one thing
 * everywhere on the page — a count of residents.
 *
 * **The unrecorded group is a bar like any other and is coloured like one.** It
 * is not an error state and must not be drawn as one: §39 makes a purok
 * optional, so those residents are as registered as anybody else and the
 * figure is a fact about the register rather than a warning about it. What
 * makes it read is the label the server put on it
 * (`./purok-population.tsx`), not a colour.
 *
 * `"use client"`, because recharts measures and renders in the browser. It takes
 * plain data: the widget that fetched the aggregate stays a server component and
 * the entries cross the boundary as JSON. The whole SVG appears only once a
 * browser has laid the DOM out — which is the other reason the links could not
 * have lived in here even if there were any, and why the list beside the chart
 * is what the server sends and what a screen reader reads.
 */

/**
 * One purok's bar: what it is called, how many live there, and the key that
 * keeps two spellings of it one row.
 *
 * **`key` is the aggregate's fold and `label` is a person's word for it.** The
 * repository groups trimmed and case-folded, so the key is what `San Roque` and
 * `san roque` have in common and the label is one of the spellings the register
 * actually holds — a bar reading `san roque` would be the grouping rule on
 * screen (`src/modules/dashboard/repository.ts`).
 *
 * **The group with no purok recorded arrives here with `key: ""`**, which no
 * recorded purok can collide with: the aggregate folds an empty or
 * whitespace-only value to `null`, so an empty key is a value the register
 * cannot hold. Its `label` is the registry's own words for the group, resolved
 * on the server, so the axis and the list beside it call it the same thing.
 *
 * No `href`, deliberately — see above.
 *
 * Declared here rather than beside the widget that builds it, because it is this
 * component's input and that file imports this one: the other direction would be
 * a cycle.
 */
export type PurokPopulationEntry = {
  /** The grouping key — this entry's React key. `""` for the unrecorded group. */
  readonly key: string;
  /** What a person reads on the axis. */
  readonly label: string;
  readonly total: number;
};

/**
 * The one series, and the one token it may name.
 *
 * Built at module scope because it is a constant: the builder validates the key
 * and the token once, at import, rather than on every render — and a config
 * assembled per render would be a new object identity for recharts to diff
 * against for no gain.
 */
const POPULATION = buildChartConfig([
  { key: "total", label: "Residents", token: "--chart-1" },
]);

/**
 * How tall one bar's row is, and the padding around the plot.
 *
 * A function of how many entries there are rather than a fixed aspect ratio, as
 * the barangay chart's is: a barangay has a handful of puroks, but the column is
 * free text and an unnormalized register can hold a great many spellings of
 * them — which is precisely the data-quality signal this widget exists to show,
 * so it must be drawn rather than squeezed into a video aspect. The card scrolls
 * instead (`./purok-population.tsx`).
 */
const ROW_HEIGHT = 28;
const PLOT_PADDING = 16;

/**
 * How tall the plot is for a given number of bars.
 *
 * A function rather than the expression written at both call sites, because the
 * suspense fallback has to be exactly this tall — a fallback shaped to a
 * different number would let the card jump the moment the figures arrived, which
 * is the reflow every other widget's fallback is shaped to avoid
 * (`./widget-frame.tsx`).
 */
function plotHeight(bars: number): number {
  return bars * ROW_HEIGHT + PLOT_PADDING * 2;
}

/**
 * Room for the longest label the axis writes out.
 *
 * Wider than the barangay chart's, because the widest label here is not a purok
 * at all — it is the sentence naming the group with none recorded, and §39's
 * optional field makes that group the ordinary case rather than a rare one.
 */
const LABEL_AXIS_WIDTH = 148;

export function PurokPopulationChart({
  entries,
}: {
  readonly entries: PurokPopulationEntry[];
}) {
  return (
    <ChartContainer
      config={POPULATION}
      className="aspect-auto w-full"
      style={{ height: plotHeight(entries.length) }}
    >
      <BarChart
        accessibilityLayer
        layout="vertical"
        // Horizontal bars, so a purok's name reads left to right at any length:
        // it is administrator-entered free text with no bound a vertical axis
        // could be laid out against.
        data={entries}
        margin={{ top: PLOT_PADDING, right: PLOT_PADDING, bottom: 0, left: 0 }}
      >
        {/*
          The value axis is hidden rather than absent: recharts needs it to scale
          the bars, and every number is written beside its label in the list
          below.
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
 * What the card holds while the barangay's puroks are still being counted.
 *
 * The number of rows is the caller's, because only the caller can guess it —
 * and unlike §39's and §40's closed value sets there is no tuple to read it off,
 * so it is a guess rather than a fact (`./purok-population.tsx` says which
 * number and why).
 *
 * It lives here, beside the chart, so the height is `plotHeight`'s and not a
 * second guess at it: a fallback whose block was written to a number would stop
 * matching the first time a bar changed thickness. That it is exported from a
 * `"use client"` module is immaterial — it renders plain elements, and a server
 * component may render a client component.
 *
 * **The list half is laid out exactly as the settled list is**, and that is the
 * same requirement as the plot's height rather than a stylistic echo: the rows
 * carry `divide-y` and no gap because the real ones do
 * (`./purok-population.tsx`), and a fallback using a `gap` instead would be
 * taller than what replaces it — so the card would contract the moment the
 * figures arrived, which is the reflow this whole component exists to avoid.
 * The `h-4` block sits inside the same `py-2` row as the text it stands in for.
 */
export function PurokPopulationSkeleton({ rows }: { readonly rows: number }) {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="w-full" style={{ height: plotHeight(rows) }} />

      <div className="flex flex-col divide-y divide-border text-sm">
        {Array.from({ length: rows }, (_unused, row) => (
          <div key={row} className="flex items-baseline justify-between gap-4 py-2">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-12" />
          </div>
        ))}
      </div>
    </div>
  );
}
