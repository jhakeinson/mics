import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const uiDirectory = fileURLToPath(new URL("../../src/components/ui", import.meta.url));

const componentFiles = readdirSync(uiDirectory).filter((name) => name.endsWith(".tsx"));

const HEX_LITERAL = /#[0-9a-fA-F]{3,8}\b/;

const TAILWIND_PALETTE = [
  "slate", "gray", "zinc", "neutral", "stone", "red", "orange", "amber", "yellow",
  "lime", "green", "emerald", "teal", "cyan", "sky", "blue", "indigo", "violet",
  "purple", "fuchsia", "pink", "rose", "white", "black",
].join("|");

const PALETTE_CLASS = new RegExp(
  `\\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration|shadow|caret|divide|placeholder|accent)-(?:${TAILWIND_PALETTE})\\b`,
);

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
