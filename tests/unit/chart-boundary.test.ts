import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const sourceDirectory = fileURLToPath(new URL("../../src", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = `${directory}/${entry}`;

    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }

    return /\.(?:ts|tsx|css)$/.test(entry) ? [path] : [];
  });
}

// Sorted, because `readdirSync` returns filesystem order: an assertion on the
// *set* of files that happens to pass on one checkout and fails on a CI
// container reads like a boundary violation rather than the ordering it is.
const files = sourceFiles(sourceDirectory)
  .map((path) => [relative(sourceDirectory, path), readFileSync(path, "utf8")] as const)
  .sort(([a], [b]) => a.localeCompare(b));

function named(predicate: (source: string) => boolean): string[] {
  return files.filter(([, source]) => predicate(source)).map(([name]) => name);
}

function sourceOf(name: string): string {
  const found = files.find(([candidate]) => candidate === name);

  if (!found) {
    throw new Error(`${name} is not under src/`);
  }

  return found[1];
}

const STYLESHEET = "app/globals.css";
const BUILDER = "lib/charts/chart-config.ts";
const PRIMITIVE = "components/ui/chart.tsx";

/**
 * A pinned assertion in the sense of CODING_STANDARDS 8.5, for ticket #115's
 * "one builder produces every chart config in the codebase".
 *
 * The type does most of that work already: `ChartConfig.color` is a branded
 * reference only `buildChartConfig` can mint, so a config assembled at a call
 * site does not compile. What the type cannot see is the cast that gets around
 * it, or a second chart component built directly on recharts and never passing
 * through the primitive at all. Both are what these assertions are for, and
 * both are a decision to argue with rather than a lint to silence.
 *
 * Tests are deliberately not scanned: forging a config the builder would have
 * refused is how `chart-style-injection.test.tsx` proves the seam holds.
 */
describe("every chart goes through the primitive and the builder", () => {
  it("has source files to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  /**
   * Widened by ticket 118, which drew the first chart, and the widening is the
   * design rather than a concession to it.
   *
   * `buildChartConfig` takes a *token name* — `{ token: "--chart-1" }` — so a
   * caller naming one is the whole of the intended API, and "nowhere else"
   * could only have held while nothing drew a chart. What the guard is actually
   * for is a `--chart-N` reaching a stylesheet, a `style` attribute or a
   * recharts `fill` without passing the builder, which is the assertion below:
   * a file may name a token only if it hands it to the builder in the same
   * file. The builder is what turns the name into the `var(--chart-N)` the
   * `<style>` element receives, and it is the only thing that can
   * (`ChartColorReference`).
   */
  it("names --chart-* only where a config is built from it", () => {
    const namesToken = named((source) => /--chart-\d/.test(source));

    expect(namesToken).toContain(STYLESHEET);
    expect(namesToken).toContain(BUILDER);
    expect(
      namesToken
        .filter((name) => name !== STYLESHEET && name !== BUILDER)
        .filter((name) => !/\bbuildChartConfig\s*\(/.test(sourceOf(name))),
    ).toEqual([]);
  });

  /**
   * Not "only the primitive imports recharts": the next ticket draws a chart,
   * and a `<BarChart>` is imported from recharts by whoever composes it —
   * shadcn's recipe is built that way and re-exporting every mark through the
   * primitive would be a large deviation for no safety. What must hold is that
   * nobody reaches recharts *instead of* the primitive, which is the assertion
   * below and is one the dashboard tickets satisfy without editing it.
   */
  it("reaches recharts only alongside the owned primitive", () => {
    const usesRecharts = named((source) => /from ["']recharts["']/.test(source));

    expect(usesRecharts).toContain(PRIMITIVE);
    expect(
      usesRecharts
        .filter((name) => name !== PRIMITIVE)
        .filter((name) => !/from ["']@\/components\/ui\/chart["']/.test(sourceOf(name))),
    ).toEqual([]);
  });

  /**
   * ADR-0025 from the other end: a chart needs no branding lookup, so a file
   * that draws one may not perform a branding lookup. This is what keeps the
   * `ChartConfig` guard from being walked around through a `fill` or a `stroke`
   * on a recharts mark, which is a prop neither the brand nor the builder sees.
   */
  it("draws a chart without reading the branding row", () => {
    expect(
      named(
        (source) =>
          /from ["'](?:recharts|@\/components\/ui\/chart)["']/.test(source) &&
          /from ["']@\/modules\/branding/.test(source),
      ),
    ).toEqual([]);
  });

  it("mints a colour reference only in the builder", () => {
    expect(named((source) => /\bas\s+ChartColorReference\b/.test(source))).toEqual([BUILDER]);
  });

  it("casts nothing to a chart config", () => {
    expect(named((source) => /\bas\s+(?:unknown\s+as\s+)?ChartConfig\b/.test(source))).toEqual(
      [],
    );
  });

  /**
   * ADR-0025 again, from the other end: `tests/unit/chart-config.test.ts` shows
   * the built config carries no branding value, and this shows the module that
   * builds it cannot read one.
   */
  it("builds a config without consulting the branding row", () => {
    const builder = files.find(([name]) => name === BUILDER)?.[1];

    expect(builder).toBeDefined();
    expect(builder).not.toMatch(/from ["']@?[./\w-]*branding/);
    expect(builder).not.toMatch(/\bdb\b|drizzle/);
  });
});
