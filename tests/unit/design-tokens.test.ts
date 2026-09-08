import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { DESIGN_TOKEN_NAMES, DESIGN_TOKEN_PAIRS } from "@/modules/branding/tokens";

const stylesheet = readFileSync(
  fileURLToPath(new URL("../../src/app/globals.css", import.meta.url)),
  "utf8",
);

/** The declarations inside one top-level rule of the stylesheet. */
function blockFor(selector: string): string {
  const start = stylesheet.indexOf(`${selector} {`);
  expect(start, `${selector} is missing from globals.css`).toBeGreaterThan(-1);

  const end = stylesheet.indexOf("\n}", start);
  return stylesheet.slice(start, end);
}

function declaredValue(block: string, token: string): string | undefined {
  return new RegExp(`^\\s*--${token}:\\s*(.+);$`, "m").exec(block)?.[1];
}

/** The `L` of an `oklch(L C H)` declaration, on oklch's 0–1 scale. */
function lightnessOf(block: string, token: string): number {
  const declaration = declaredValue(block, token);
  const lightness = /^oklch\(\s*([0-9.]+)/.exec(declaration ?? "")?.[1];

  expect(lightness, `--${token} is not an oklch declaration`).toBeDefined();
  return Number(lightness);
}

const MINIMUM_LIGHTNESS_GAP = 0.3;

describe("the design token contract", () => {
  // PRD §64.1: the platform theme is what a municipality with no branding row
  // renders as, so every token needs a default even before Phase 3 exists.
  describe.each([":root", ".dark"])("%s", (selector) => {
    const block = blockFor(selector);

    it.each(DESIGN_TOKEN_NAMES)("declares --%s", (token) => {
      expect(declaredValue(block, token)).toBeDefined();
    });

    // §17.2: branding arrives as hex and is converted once, on emit. A default
    // in another colour space means two conversions and two rounding stories.
    it.each(DESIGN_TOKEN_NAMES)("declares --%s in oklch", (token) => {
      expect(declaredValue(block, token)).toMatch(/^oklch\(/);
    });

    // CODING_STANDARDS 6.3. A floor on the lightness gap, not a WCAG contrast
    // check: it is here to catch a foreground that has drifted onto its own
    // surface, which is the failure a palette edit actually produces.
    it.each(DESIGN_TOKEN_PAIRS)(
      "keeps --$foreground legible on --$surface",
      ({ surface, foreground }) => {
        const gap = Math.abs(lightnessOf(block, surface) - lightnessOf(block, foreground));

        expect(gap).toBeGreaterThanOrEqual(MINIMUM_LIGHTNESS_GAP);
      },
    );
  });

  // The tokens are only overridable per tenant because Tailwind's utilities
  // read them at the use site. `@theme inline` is what makes that true; a
  // non-inline theme bakes the value in and a wrapper override does nothing.
  it("exposes every token to Tailwind through an inline theme", () => {
    const theme = blockFor("@theme inline");

    for (const token of DESIGN_TOKEN_NAMES) {
      expect(theme).toContain(`--color-${token}: var(--${token});`);
    }
  });
});
