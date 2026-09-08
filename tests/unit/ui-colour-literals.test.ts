import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { HEX_LITERAL, PALETTE_CLASS } from "../helpers/colour-literals";

const uiDirectory = fileURLToPath(new URL("../../src/components/ui", import.meta.url));

const componentFiles = readdirSync(uiDirectory).filter((name) => name.endsWith(".tsx"));

// CODING_STANDARDS 6.2: a literal colour in a component is invisible to a
// tenant's palette, so white-labelling silently half-works. Cheaper to catch
// here than in a screenshot of the wrong municipality's branding.
describe("owned shadcn/ui source resolves colour through tokens", () => {
  it("has components to check", () => {
    expect(componentFiles.length).toBeGreaterThan(0);
  });

  it.each(componentFiles)("%s contains no hex literal", (name) => {
    expect(readFileSync(`${uiDirectory}/${name}`, "utf8")).not.toMatch(HEX_LITERAL);
  });

  it.each(componentFiles)("%s contains no Tailwind palette class", (name) => {
    expect(readFileSync(`${uiDirectory}/${name}`, "utf8")).not.toMatch(PALETTE_CLASS);
  });
});
