import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { HEX_LITERAL, OKLCH_LITERAL, PALETTE_CLASS } from "../helpers/colour-literals";

const sourceDirectory = fileURLToPath(new URL("../../src", import.meta.url));

function filesUnder(directory: string, extensions: readonly string[]): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = `${directory}/${entry}`;

    if (statSync(path).isDirectory()) {
      return filesUnder(path, extensions);
    }

    return extensions.some((extension) => entry.endsWith(extension)) ? [path] : [];
  });
}

function checkable(
  directory: string,
  extensions: readonly string[],
  exempt: readonly string[] = [],
) {
  return filesUnder(directory, extensions)
    .map((path) => [relative(sourceDirectory, path), path] as const)
    .filter(([name]) => !exempt.includes(name));
}

// CODING_STANDARDS 6.2: a literal colour in a component is invisible to a
// tenant's palette, so white-labelling silently half-works. Cheaper to catch
// here than in a screenshot of the wrong municipality's branding.
//
// Every component, not only `src/components/ui`: the owned shadcn source is
// where a literal is most likely to arrive, but a page or a failure state that
// names its own colour breaks white-labelling just as thoroughly.
const CHART_COMPONENT = "components/ui/chart.tsx";

/**
 * The one component whose hex literals are not colours (#115, CODING_STANDARDS
 * 8.5).
 *
 * recharts hard-codes `stroke="#ccc"` onto its own grid lines and `#fff` onto
 * its own dots and sectors. shadcn's owned `chart` source overrides them with
 * `[&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border` — the hex
 * appears inside an *attribute selector*, as the thing being matched and
 * replaced by a token. Exempting the file wholesale would hide a real literal
 * arriving later, so the exemption is the shape rather than the file: strip
 * every `[stroke='#…']` and the remainder is held to the same rule as every
 * other component.
 *
 * Not a `/g` regex: `RegExp.test` leaves `lastIndex` behind on a global one, so
 * sharing it between the `replace` and the `toMatch` below would make a retried
 * run resume mid-file and report no selector in a file that has five.
 */
const RECHARTS_DEFAULT_SELECTOR = /\[stroke='#[0-9a-fA-F]{3,8}'\]/;

const files = checkable(sourceDirectory, [".tsx"], [CHART_COMPONENT]);

const brandingDirectory = `${sourceDirectory}/modules/branding`;

/**
 * `colour.ts` is the one module allowed to spell a colour out: it *is* the hex
 * grammar and the two text colours a surface is paired against (§17.2, story
 * 14). Exempting it by name is the point of having one conversion module —
 * every other file in the directory has to go through it.
 */
const BRANDING_EXEMPTIONS = ["modules/branding/colour.ts"];

// Story 15: the guard has to reach the code that implements white-labelling,
// not only the components that consume it. A literal here would be a colour
// that no tenant's palette can move, emitted from the module whose whole job
// is that it can.
const brandingFiles = checkable(brandingDirectory, [".ts", ".tsx"], BRANDING_EXEMPTIONS);

describe("every component resolves colour through tokens", () => {
  it("has components to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)("%s contains no hex literal", (_name, path) => {
    expect(readFileSync(path, "utf8")).not.toMatch(HEX_LITERAL);
  });

  it.each(files)("%s contains no Tailwind palette class", (_name, path) => {
    expect(readFileSync(path, "utf8")).not.toMatch(PALETTE_CLASS);
  });
});

describe("the chart component names recharts' defaults only to replace them", () => {
  const source = () => readFileSync(`${sourceDirectory}/${CHART_COMPONENT}`, "utf8");

  it("says why it is exempt", () => {
    expect(source()).toContain("exempt from the colour-literal guard");
  });

  it("spells out a hex only inside a [stroke='…'] selector", () => {
    const withoutSelectors = source().replace(
      new RegExp(RECHARTS_DEFAULT_SELECTOR, "g"),
      "",
    );

    expect(withoutSelectors).not.toMatch(HEX_LITERAL);
  });

  it("still has such a selector to exempt", () => {
    expect(source()).toMatch(RECHARTS_DEFAULT_SELECTOR);
  });

  it("contains no Tailwind palette class", () => {
    expect(source()).not.toMatch(PALETTE_CLASS);
  });
});

describe("the branding modules emit no colour of their own", () => {
  it("has branding modules to check", () => {
    expect(brandingFiles.length).toBeGreaterThan(0);
  });

  it.each(brandingFiles)("%s contains no hex literal", (_name, path) => {
    expect(readFileSync(path, "utf8")).not.toMatch(HEX_LITERAL);
  });

  it.each(brandingFiles)("%s contains no Tailwind palette class", (_name, path) => {
    expect(readFileSync(path, "utf8")).not.toMatch(PALETTE_CLASS);
  });

  it.each(brandingFiles)("%s spells out no oklch value either", (_name, path) => {
    expect(readFileSync(path, "utf8")).not.toMatch(OKLCH_LITERAL);
  });

  it.each(BRANDING_EXEMPTIONS)("%s says why it is exempt", (name) => {
    expect(readFileSync(`${sourceDirectory}/${name}`, "utf8")).toContain(
      "exempt from the colour-literal guard",
    );
  });
});
