import { renderToStaticMarkup } from "react-dom/server";
import { Bar, BarChart, XAxis } from "recharts";
import { describe, expect, it } from "vitest";

import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { buildChartConfig } from "@/lib/charts/chart-config";

/**
 * Ticket #115: the owned primitive renders, and renders the palette.
 *
 * Nothing in MICS draws a chart yet, so without this the first proof that
 * `recharts@3.8.0` and the generated source agree would be a dashboard in a
 * later ticket.
 *
 * What this seam can show is the half that decides the colours:
 * `buildChartConfig` turns a token name into a reference and `ChartStyle`
 * writes it into a rule scoped to this chart. It cannot show the bars — a
 * `ResponsiveContainer` measures the DOM before recharts draws anything, so
 * server-rendered markup ends at an empty wrapper and the `fill` below resolves
 * only in a browser. The bars are `tests/e2e`'s to assert, on a rendered
 * dashboard; asserting them here would need a DOM environment the unit project
 * deliberately does not have.
 */

const CONFIG = buildChartConfig([
  { key: "male", label: "Male", token: "--chart-1" },
  { key: "female", label: "Female", token: "--chart-2" },
]);

function chart(): string {
  return renderToStaticMarkup(
    <ChartContainer config={CONFIG}>
      <BarChart data={[{ month: "January", male: 3, female: 4 }]}>
        <XAxis dataKey="month" />
        <ChartTooltip content={<ChartTooltipContent />} />
        <ChartLegend content={<ChartLegendContent />} />
        <Bar dataKey="male" fill="var(--color-male)" />
        <Bar dataKey="female" fill="var(--color-female)" />
      </BarChart>
    </ChartContainer>,
  );
}

describe("the chart primitive", () => {
  it("declares each series against the platform token it named", () => {
    expect(chart()).toContain("--color-male: var(--chart-1);");
    expect(chart()).toContain("--color-female: var(--chart-2);");
  });

  it("scopes the palette to this chart rather than the document", () => {
    const id = /data-chart="([^"]+)"/.exec(chart())?.[1];

    expect(id).toBeDefined();
    expect(chart()).toContain(`[data-chart=${id}]`);
  });

  /**
   * The generated source stripped colons from `React.useId`, which is what
   * React 18's `:r0:` needed; React 19.2 mints `_R_0_`. `ChartContainer` strips
   * to the identifier grammar instead, so a third format does not silently cost
   * every chart its palette — `ChartStyle` writes nothing for an id it does not
   * recognise, and nothing is what that failure would look like.
   */
  it("generates an id the style element will accept", () => {
    expect(/data-chart="chart-[A-Za-z0-9_-]+"/.test(chart())).toBe(true);
  });

  /**
   * `ChartStyle` writes nothing for an id it cannot scope a rule to, and
   * nothing is indistinguishable from a chart that simply has no palette. So a
   * caller-supplied id is refused where it is written rather than repaired
   * where it is read — a developer's own literal, held to the grammar a series
   * key is held to.
   */
  it.each(["San Jose", "a.b", "", "!!!", "r0] * "])("refuses the id %j", (id) => {
    expect(() =>
      renderToStaticMarkup(
        <ChartContainer id={id} config={CONFIG}>
          <BarChart data={[]}>
            <Bar dataKey="male" />
          </BarChart>
        </ChartContainer>,
      ),
    ).toThrow(/not an identifier/);
  });

  it("accepts an id that is already an identifier, unchanged", () => {
    const html = renderToStaticMarkup(
      <ChartContainer id="residents-by-barangay" config={CONFIG}>
        <BarChart data={[]}>
          <Bar dataKey="male" />
        </BarChart>
      </ChartContainer>,
    );

    expect(html).toContain('data-chart="chart-residents-by-barangay"');
    expect(html).toContain("[data-chart=chart-residents-by-barangay]");
  });

  it("puts no colour in the markup but the two it was given", () => {
    const html = chart();

    expect([...html.matchAll(/var\(--chart-\d\)/g)].map(([match]) => match)).toEqual([
      "var(--chart-1)",
      "var(--chart-2)",
    ]);
  });
});
