/**
 * Every chart config in MICS is built here, and a chart config can only name a
 * colour the platform already emits.
 *
 * `ChartStyle` in `src/components/ui/chart.tsx` writes this config into a
 * `<style>` element through `dangerouslySetInnerHTML`. That is the path
 * CODING_STANDARDS 2.3 closes: a value is validated before it reaches a
 * stylesheet. A municipality's colours are administrator-supplied text
 * (§17.2, story 13), so handing one to a chart would put administrator text
 * inside a stylesheet with nothing in between — and "read the branding row and
 * pass it through" is the obvious implementation, which is why the shape has to
 * refuse it rather than the call sites remember not to.
 *
 * So a config is never assembled at a call site. `buildChartConfig` is the only
 * producer, it takes a *token name* rather than a colour, and the five names it
 * accepts are the platform's own. Charts are tenant-neutral; ADR-0025 is the
 * argument and is not restated here.
 *
 * The guard has two halves, because one of them cannot reach everywhere:
 *
 * - **A type error wherever the shape could carry a colour.** `color` is a
 *   `ChartColorReference`, a branded string this module alone produces, so
 *   `{ color: "#0f0" }` does not compile — at a call site, or inside the owned
 *   component.
 * - **A runtime refusal where the type cannot reach.** A cast, an `any`, or a
 *   value parsed out of JSON erases the brand, and `ChartStyle` interpolates
 *   the series *key* into a declaration too. Both are checked below, against
 *   the emitted tokens and a CSS-identifier grammar, and `ChartStyle` re-checks
 *   them at the `dangerouslySetInnerHTML` itself.
 */

import type * as React from "react";

/**
 * The platform's categorical series palette, declared in `:root` in
 * `src/app/globals.css` and exposed to Tailwind through `@theme inline`.
 *
 * These are the only colours a chart may name. They are deliberately absent
 * from `DESIGN_TOKEN_NAMES`, so they are identical on every tenant, branded or
 * not (ADR-0025). `tests/unit/chart-config.test.ts` pins this list against the
 * stylesheet, so a token renamed there and not here fails rather than resolving
 * to an undefined custom property at render time.
 */
export const CHART_SERIES_TOKENS = [
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
] as const;

export type ChartSeriesToken = (typeof CHART_SERIES_TOKENS)[number];

declare const CHART_COLOR_REFERENCE: unique symbol;

/**
 * A `var(--chart-N)` reference, and nothing else.
 *
 * The brand is phantom: at runtime this is the string it looks like, and the
 * whole of its job is that no literal is assignable to it. The only way to
 * obtain one is `buildChartConfig`, which is what makes "one builder produces
 * every config" a property of the types rather than a convention.
 */
export type ChartColorReference = string & {
  readonly [CHART_COLOR_REFERENCE]: "chart-token";
};

/**
 * A chart's series, keyed by the datum key recharts reads.
 *
 * This is shadcn's `ChartConfig` with its `color` narrowed to a token
 * reference, and with its `theme` variant removed: that variant exists to give
 * a chart a second palette under `.dark`, and MICS has exactly one theme
 * (`tests/unit/dark-mode-retired.test.ts`). Keeping it would have been a second
 * un-narrowed `string` channel into the same `<style>` element, serving a
 * selector nothing ever sets.
 */
export type ChartConfig = Record<
  string,
  {
    label?: React.ReactNode;
    icon?: React.ComponentType;
    color?: ChartColorReference;
  }
>;

export type ChartSeries = {
  /**
   * The datum key recharts reads, and the `--color-<key>` the config declares.
   * It is interpolated into a stylesheet, so it is an identifier, not text.
   */
  readonly key: string;
  readonly label: string;
  readonly token: ChartSeriesToken;
};

/**
 * The subset of a CSS identifier a series key may use.
 *
 * Narrower than CSS allows on purpose: a series key is written by a developer
 * next to a database column name, so there is no legitimate key this rejects,
 * and everything that could close the `--color-<key>:` declaration and open a
 * new rule is outside it. Leading `_` is excluded too, which is what keeps
 * `__proto__` out of the accumulator below.
 */
const SERIES_KEY = /^[A-Za-z][A-Za-z0-9_-]*$/;

const TOKEN_REFERENCES: ReadonlySet<string> = new Set(
  CHART_SERIES_TOKENS.map((token) => `var(${token})`),
);

/**
 * Whether a value is one of the five references this module produces.
 *
 * An allow-list of exact strings rather than a grammar: "looks like a
 * `var()`" is a shape an attacker controls, and "is one of these five" is not.
 * `ChartStyle` calls this on the way into `dangerouslySetInnerHTML`, where the
 * brand has already been erased by whatever cast got a value that far.
 */
export function isChartColorReference(value: unknown): value is ChartColorReference {
  return typeof value === "string" && TOKEN_REFERENCES.has(value);
}

/** Whether a key is safe to interpolate into a custom-property declaration. */
export function isChartSeriesKey(value: unknown): value is string {
  return typeof value === "string" && SERIES_KEY.test(value);
}

function chartColorReference(token: ChartSeriesToken): ChartColorReference {
  return `var(${token})` as ChartColorReference;
}

/**
 * The one producer of a `ChartConfig`.
 *
 * Refuses by throwing rather than returning a sentinel, which is the opposite
 * of CODING_STANDARDS 2.1 and deliberate: 2.1 is about a boundary parsing
 * untrusted input, where a malformed value is an expected condition. Nothing
 * here is a boundary. The type has already refused every literal a call site
 * could write, so this arm only fires when the type was circumvented — a cast,
 * an `any`, a value deserialized as `string` — and a chart that cannot be
 * coloured safely must not render with the value in it. A sentinel would leave
 * the caller a config to render anyway; an exception leaves it none.
 */
export function buildChartConfig(series: readonly ChartSeries[]): ChartConfig {
  const config: ChartConfig = {};

  for (const { key, label, token } of series) {
    if (!isChartSeriesKey(key)) {
      throw new Error(
        `chart config: series key ${JSON.stringify(key)} is not a CSS identifier`,
      );
    }

    if (Object.hasOwn(config, key)) {
      throw new Error(`chart config: series key ${JSON.stringify(key)} is declared twice`);
    }

    if (!CHART_SERIES_TOKENS.includes(token)) {
      throw new Error(
        `chart config: ${JSON.stringify(token)} is not one of the platform's chart tokens. ` +
          "A chart names a token, never a colour (ADR-0025).",
      );
    }

    config[key] = { label, color: chartColorReference(token) };
  }

  return config;
}
