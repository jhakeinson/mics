import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { HEX_LITERAL, PALETTE_CLASS } from "../helpers/colour-literals";

const sourceDirectory = fileURLToPath(new URL("../../src", import.meta.url));

function componentFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = `${directory}/${entry}`;

    if (statSync(path).isDirectory()) {
      return componentFiles(path);
    }

    return entry.endsWith(".tsx") ? [path] : [];
  });
}

// CODING_STANDARDS 6.2: a literal colour in a component is invisible to a
// tenant's palette, so white-labelling silently half-works. Cheaper to catch
// here than in a screenshot of the wrong municipality's branding.
//
// Every component, not only `src/components/ui`: the owned shadcn source is
// where a literal is most likely to arrive, but a page or a failure state that
// names its own colour breaks white-labelling just as thoroughly.
const files = componentFiles(sourceDirectory).map(
  (path) => [relative(sourceDirectory, path), path] as const,
);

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
