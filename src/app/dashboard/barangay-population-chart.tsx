"use client";

import { Bar, BarChart, XAxis, YAxis } from "recharts";

import type { DashboardDistributionEntry } from "@/app/api/dashboard/payload";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { buildChartConfig } from "@/lib/charts/chart-config";

/**
 * §48's population-by-barangay bars — this phase's first chart (PRD §48, §77;
 * ADR-0025; tickets 115 and 118).
 *
 * **The config comes from the shared builder and names a token, not a colour.**
 * `buildChartConfig` is the only producer of a `ChartConfig` and the only thing
 * that can mint the branded reference its `color` requires, so the palette here
 * is the platform's `--chart-1` and cannot be the municipality's. ADR-0025 is
 * the argument — that a chart is read comparatively and a tenant-supplied
 * palette makes two municipalities' charts mean different things — and
 * `@/lib/charts/chart-config` is the mechanism. Neither is restated here.
 *
 * **The chart draws the bars and carries none of the links.** A
 * `ResponsiveContainer` measures the DOM before recharts emits any geometry, so
 * the server renders this component to an empty wrapper and the whole of the
 * SVG appears only once a browser has laid it out. An anchor inside it would
 * therefore be absent from the document the server sent, unfollowable without
 * JavaScript and invisible to anything reading the markup. So the entries'
 * links are server-rendered list items beside the chart
 * (`./barangay-population.tsx`), and that list doubles as the chart's
 * accessible equivalent — which a bar chart needs regardless.
 *
 * **It reads no branding row and holds no colour literal**, which
 * `tests/unit/chart-boundary.test.ts` enforces over the whole of `src`: a
 * `fill` written as a hex here would be a way around the guarded config, since
 * a recharts prop is seen by neither the brand nor the builder.
 *
 * `"use client"`, because recharts measures and renders in the browser. It is
 * the only client component in §48's dashboard, and it takes plain data: the
 * widget that fetched the aggregate stays a server component and the payload
 * crosses the boundary as JSON.
 */

/**
 * One entry of the distribution, with the address it opens.
 *
 * The payload's entry plus an `href`, computed on the server by the pure
 * mapping module and carried down rather than rebuilt in the browser
 * (`./metric-links.ts`) — which is what keeps this client half free of §52's
 * contract, and why the link a reader follows is the same string a unit test
 * can assert on.
 *
 * Declared here rather than beside the widget that builds it, because it is
 * this component's input and the widget imports the component: the other
 * direction would be a cycle, type-only today and a real one the first time
 * either file needed a value from the other.
 *
 * Extended from the payload rather than re-listed, so the endpoint's answer and
 * the chart's input cannot drift into two readings of an entry: a field the
 * aggregate stops returning stops compiling here.
 */
export type BarangayPopulationEntry = DashboardDistributionEntry & {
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
const POPULATION = buildChartConfig([
  { key: "total", label: "Residents", token: "--chart-1" },
]);

/**
 * How tall one bar's row is, and the padding around the plot.
 *
 * The chart's height is a function of how many barangays there are rather than
 * a fixed aspect ratio: a municipality has tens of them and the largest city
 * under two hundred, and an `aspect-video` card would squeeze a hundred and
 * ninety bars into something unreadable. The card scrolls instead, and every
 * barangay keeps a row a person can point at.
 */
const ROW_HEIGHT = 28;
const PLOT_PADDING = 16;

/** Room for the longest barangay name the axis has to write out. */
const NAME_AXIS_WIDTH = 132;

export function BarangayPopulationChart({
  entries,
}: {
  readonly entries: BarangayPopulationEntry[];
}) {
  return (
    <ChartContainer
      config={POPULATION}
      className="aspect-auto w-full"
      style={{ height: entries.length * ROW_HEIGHT + PLOT_PADDING * 2 }}
    >
      <BarChart
        accessibilityLayer
        layout="vertical"
        data={entries}
        margin={{ top: PLOT_PADDING, right: PLOT_PADDING, bottom: 0, left: 0 }}
      >
        {/*
          The value axis is hidden rather than absent: recharts needs it to
          scale the bars, and a reader has the number written beside the name in
          the list below — a second copy along the bottom of a tall chart is
          noise.
        */}
        <XAxis type="number" dataKey="total" hide />
        <YAxis
          type="category"
          dataKey="name"
          width={NAME_AXIS_WIDTH}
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
