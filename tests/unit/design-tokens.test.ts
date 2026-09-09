import { describe, expect, it } from "vitest";

import { DESIGN_TOKEN_NAMES, DESIGN_TOKEN_PAIRS } from "@/modules/branding/tokens";

import { declaredToken, tokenBlock } from "../helpers/design-tokens-css";

/**
 * The selector the platform theme is declared on. It is the only theme the
 * stylesheet declares: dark mode was retired with its scaffolding in #35, and
 * a tenant's palette overrides these same properties on a wrapper rather than
 * adding a block here (§64.1).
 */
const PLATFORM_THEME_SELECTOR = ":root";

/** The `L` of an `oklch(L C H)` declaration, on oklch's 0–1 scale. */
function lightnessOf(token: string): number {
  const lightness = /^oklch\(\s*([0-9.]+)/.exec(declaredToken(PLATFORM_THEME_SELECTOR, token) ?? "")?.[1];

  expect(lightness, `--${token} is not an oklch declaration`).toBeDefined();
  return Number(lightness);
}

const MINIMUM_LIGHTNESS_GAP = 0.3;

describe("the design token contract", () => {
  // PRD §64.1: the platform theme is what a municipality with no branding row
  // renders as, so every token needs a default even before Phase 3 exists.
  describe(PLATFORM_THEME_SELECTOR, () => {
    it("is declared at all", () => {
      expect(
        tokenBlock(PLATFORM_THEME_SELECTOR),
        `${PLATFORM_THEME_SELECTOR} is missing from globals.css`,
      ).toBeDefined();
    });

    it.each(DESIGN_TOKEN_NAMES)("declares --%s", (token) => {
      expect(declaredToken(PLATFORM_THEME_SELECTOR, token)).toBeDefined();
    });

    // §17.2: branding arrives as hex and is converted once, on emit. A default
    // in another colour space means two conversions and two rounding stories.
    it.each(DESIGN_TOKEN_NAMES)("declares --%s in oklch", (token) => {
      expect(declaredToken(PLATFORM_THEME_SELECTOR, token)).toMatch(/^oklch\(/);
    });

    // CODING_STANDARDS 6.3. A floor on the lightness gap, not a WCAG contrast
    // check: it is here to catch a foreground that has drifted onto its own
    // surface, which is the failure a palette edit actually produces.
    it.each(DESIGN_TOKEN_PAIRS)(
      "keeps --$foreground legible on --$surface",
      ({ surface, foreground }) => {
        const gap = Math.abs(lightnessOf(surface) - lightnessOf(foreground));

        expect(gap).toBeGreaterThanOrEqual(MINIMUM_LIGHTNESS_GAP);
      },
    );
  });

  // The tokens are only overridable per tenant because Tailwind's utilities
  // read them at the use site. `@theme inline` is what makes that true; a
  // non-inline theme bakes the value in and a wrapper override does nothing.
  it("exposes every token to Tailwind through an inline theme", () => {
    const theme = tokenBlock("@theme inline");

    expect(theme, "@theme inline is missing from globals.css").toBeDefined();

    for (const token of DESIGN_TOKEN_NAMES) {
      expect(theme).toContain(`--color-${token}: var(--${token});`);
    }
  });
});
