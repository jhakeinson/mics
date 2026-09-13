import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ChartStyle } from "@/components/ui/chart";
import { buildChartConfig, type ChartConfig } from "@/lib/charts/chart-config";

/**
 * Ticket #115: the last thing before the stylesheet.
 *
 * `tests/unit/chart-config.test.ts` proves the builder refuses a raw colour.
 * This proves the refusal is not the only thing standing between a value and
 * `dangerouslySetInnerHTML` — because the type it enforces is erased by a cast,
 * and a cast is exactly what "just pass the branding colour through" looks like
 * once the compiler has objected once.
 *
 * So every config below is one the builder would never have produced, forced
 * into the component's prop. None of them may reach the markup.
 */

const INJECTION = "url(https://example.test/exfiltrate)";

/** What a caller writes when it has stopped arguing with the compiler. */
function forced(config: Record<string, { label?: string; color?: string }>): ChartConfig {
  return config as unknown as ChartConfig;
}

function markup(id: string, config: ChartConfig): string {
  return renderToStaticMarkup(<ChartStyle id={id} config={config} />);
}

describe("ChartStyle writes only what it recognises", () => {
  it("writes a built config", () => {
    const html = markup(
      "chart-r0",
      buildChartConfig([{ key: "male", label: "Male", token: "--chart-1" }]),
    );

    expect(html).toContain("[data-chart=chart-r0]");
    expect(html).toContain("--color-male: var(--chart-1);");
  });

  it.each([
    ["a hex read from the branding row", "#1d4ed8"],
    ["an oklch value", "oklch(0.48 0.135 253)"],
    ["a token that is not a chart token", "var(--primary)"],
    ["a declaration that closes the rule", `var(--chart-1); } * { background: ${INJECTION}` ],
  ])("drops a series coloured with %s", (_name, colour) => {
    const html = markup("chart-r0", forced({ male: { label: "Male", color: colour } }));

    expect(html).not.toContain(colour);
    expect(html).not.toContain("--color-male");
  });

  it("drops a series whose entry is not an object at all", () => {
    const html = markup(
      "chart-r0",
      forced({
        male: null as unknown as { color?: string },
        female: { label: "Female", color: "var(--chart-2)" },
      }),
    );

    expect(html).toContain("--color-female: var(--chart-2);");
    expect(html).not.toContain("--color-male");
  });

  it("drops a series whose key would close the declaration", () => {
    const key = `male; } * { background: ${INJECTION}`;
    const html = markup("chart-r0", forced({ [key]: { label: "Male", color: "var(--chart-1)" } }));

    expect(html).not.toContain(INJECTION);
    expect(html).toBe("");
  });

  it("keeps the good series beside a refused one", () => {
    const html = markup(
      "chart-r0",
      forced({
        male: { label: "Male", color: "var(--chart-1)" },
        female: { label: "Female", color: "#1d4ed8" },
      }),
    );

    expect(html).toContain("--color-male: var(--chart-1);");
    expect(html).not.toContain("--color-female");
    expect(html).not.toContain("#1d4ed8");
  });

  it("writes nothing at all when no series is coloured", () => {
    expect(markup("chart-r0", forced({ male: { label: "Male" } }))).toBe("");
  });

  /**
   * The id lands in an unquoted attribute selector, which is the third way into
   * the same `<style>`. `ChartContainer` strips it to the identifier grammar
   * before it gets here; this is the check behind that.
   */
  it.each([
    `r0] { background: ${INJECTION} } [data-chart=r0`,
    "chart-r0 ] * ",
    "r0",
    "",
  ])("writes nothing for the id %j", (id) => {
    expect(
      markup(id, buildChartConfig([{ key: "male", label: "Male", token: "--chart-1" }])),
    ).toBe("");
  });
});
