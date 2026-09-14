import { describe, expect, it } from "vitest";

import {
  buildChartConfig,
  CHART_SERIES_TOKENS,
  isChartColorReference,
  isChartSeriesKey,
  type ChartConfig,
  type ChartSeries,
  type ChartSeriesToken,
} from "@/lib/charts/chart-config";
import {
  brandingTokenDeclarations,
  type BrandPalette,
} from "@/modules/branding/token-declarations";

import { declaredToken, tokenBlock } from "../helpers/design-tokens-css";

/**
 * Ticket #115 (PRD §17.2 story 13, CODING_STANDARDS 2.3, ADR-0025): the guard
 * that makes it safe to hand a chart a tenant's data.
 *
 * `ChartStyle` writes a config's colours into a `<style>` element through
 * `dangerouslySetInnerHTML`, so a config is the short path from an
 * administrator's text to a stylesheet. `buildChartConfig` is the only producer
 * of one, and it takes the *name* of a platform token rather than a colour.
 *
 * Everything here is pure — no request, no tenant, no database — including the
 * branded case: a branding row's colours are `brandingTokenDeclarations`'
 * input and output, both of which are functions of three strings.
 */

const SERIES: readonly ChartSeries[] = [
  { key: "male", label: "Male", token: "--chart-1" },
  { key: "female", label: "Female", token: "--chart-2" },
];

/** The same palette the seed gives a municipality, and the suite next door. */
const READABLE_PALETTE: BrandPalette = {
  primaryColor: "#1d4ed8",
  secondaryColor: "#f1f5f9",
  accentColor: "#0f766e",
};

function coloursOf(config: ChartConfig): string[] {
  return Object.values(config).map((series) => series.color ?? "");
}

describe("a chart config names a token", () => {
  it("resolves every series to a reference to an emitted token", () => {
    expect(buildChartConfig(SERIES)).toEqual({
      male: { label: "Male", color: "var(--chart-1)" },
      female: { label: "Female", color: "var(--chart-2)" },
    });
  });

  it("produces references the runtime guard recognises", () => {
    for (const colour of coloursOf(buildChartConfig(SERIES))) {
      expect(isChartColorReference(colour)).toBe(true);
    }
  });

  it("builds an empty config from no series", () => {
    expect(buildChartConfig([])).toEqual({});
  });
});

/**
 * The list in the builder is the list in the stylesheet, or a chart resolves
 * its colours to an undefined custom property and renders in recharts' own
 * palette — which looks like a design bug, not a missing token.
 */
describe("the tokens it may name are the ones the platform emits", () => {
  it("names exactly the --chart-* declared on the platform theme", () => {
    const declared = [...(tokenBlock(":root") ?? "").matchAll(/^\s*(--chart-\d+):/gm)].map(
      ([, token]) => token,
    );

    expect(declared).toEqual([...CHART_SERIES_TOKENS]);
  });

  it.each(CHART_SERIES_TOKENS)("%s has a value on the platform theme", (token) => {
    expect(declaredToken(":root", token.slice(2))).toBeDefined();
  });
});

/**
 * The first half of the guard is the type, and these are the assertions for it:
 * `@ts-expect-error` fails `pnpm typecheck` if the shape ever widens back to
 * `string`. The second half is below, for the casts that erase it.
 */
describe("a raw colour value is rejected rather than rendered", () => {
  it("does not compile as a token name", () => {
    // @ts-expect-error a hex string is not one of the platform's chart tokens
    const series: ChartSeries = { key: "male", label: "Male", token: "#1d4ed8" };

    expect(series).toBeDefined();
  });

  it("does not compile as a config assembled by hand", () => {
    // @ts-expect-error `color` is a branded reference; no literal is assignable
    const config: ChartConfig = { male: { label: "Male", color: "var(--chart-1)" } };

    expect(config).toBeDefined();
  });

  it("does not compile as an administrator-supplied colour", () => {
    // @ts-expect-error the branding row is `string`, which is the whole point
    const config: ChartConfig = { male: { label: "Male", color: READABLE_PALETTE.primaryColor } };

    expect(config).toBeDefined();
  });

  it.each([
    "#1d4ed8",
    "#fff",
    "oklch(0.48 0.135 253)",
    "red",
    "var(--primary)",
    "var(--chart-6)",
    "var(--chart-1); } body { background: url(https://example.test/x) ",
  ])("refuses %s at runtime, where a cast erased the type", (colour) => {
    expect(isChartColorReference(colour)).toBe(false);
    expect(() =>
      buildChartConfig([{ key: "male", label: "Male", token: colour as ChartSeriesToken }]),
    ).toThrow(/chart tokens/);
  });

  it("refuses a token spelled without its var() wrapper", () => {
    expect(isChartColorReference("--chart-1")).toBe(false);
  });

  it("refuses a non-string colour", () => {
    expect(isChartColorReference(undefined)).toBe(false);
    expect(isChartColorReference(null)).toBe(false);
    expect(isChartColorReference({ toString: () => "var(--chart-1)" })).toBe(false);
  });
});

/**
 * `ChartStyle` interpolates the series key into `--color-<key>:` as well as the
 * colour, so the key is a second way into the same stylesheet and is held to an
 * identifier grammar.
 */
describe("a series key is an identifier, not text", () => {
  it.each([
    "male; } body { background: url(https://example.test/x) ",
    "male: red",
    "__proto__",
    "1male",
    "-male",
    "",
    "ma le",
  ])("refuses %j", (key) => {
    expect(isChartSeriesKey(key)).toBe(false);
    expect(() =>
      buildChartConfig([{ key, label: "Male", token: "--chart-1" }]),
    ).toThrow(/CSS identifier/);
  });

  it.each(["male", "ageGroup", "under-5", "q1_2026"])("accepts %j", (key) => {
    expect(isChartSeriesKey(key)).toBe(true);
    expect(buildChartConfig([{ key, label: "x", token: "--chart-1" }])).toHaveProperty(key);
  });

  it("refuses a key declared twice, rather than silently keeping the last", () => {
    expect(() =>
      buildChartConfig([
        { key: "male", label: "Male", token: "--chart-1" },
        { key: "male", label: "Men", token: "--chart-2" },
      ]),
    ).toThrow(/twice/);
  });
});

/**
 * ADR-0025's consequence, asserted rather than assumed: a chart on a branded
 * tenant is the platform's five colours. The ADR says the decision is settled
 * and that the phase drawing the first chart owns pinning it — this is that
 * pin.
 */
describe("a config built for a branded tenant carries no branding value", () => {
  const result = brandingTokenDeclarations(READABLE_PALETTE);

  if (!result.ok) {
    throw new Error(`the fixture palette was refused: ${JSON.stringify(result.refusals)}`);
  }

  const { declarations } = result;
  const config = buildChartConfig(SERIES);
  const serialized = JSON.stringify(config);

  it("resolves every series to a token reference", () => {
    expect(coloursOf(config)).toEqual(["var(--chart-1)", "var(--chart-2)"]);
  });

  it("is identical to the config an unbranded tenant gets", () => {
    expect(config).toEqual(buildChartConfig(SERIES));
  });

  it.each(Object.values(READABLE_PALETTE))("carries no stored colour %s", (colour) => {
    expect(serialized).not.toContain(colour);
  });

  it.each(Object.entries(declarations))("carries no emitted value %s", (_token, value) => {
    expect(serialized).not.toContain(value);
  });

  it("names no token the branding emitter writes", () => {
    for (const token of Object.keys(declarations)) {
      expect(serialized).not.toContain(token);
    }
  });

  it("leaves --chart-* out of the emitted declarations", () => {
    expect(Object.keys(declarations).filter((token) => token.startsWith("--chart-"))).toEqual([]);
  });
});
