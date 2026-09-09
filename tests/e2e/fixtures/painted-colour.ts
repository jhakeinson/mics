import { type Page, expect } from "@playwright/test";

import { declaredToken } from "../../helpers/design-tokens-css";

/**
 * Comparing a declared colour with a painted one.
 *
 * Two specs need this: the token showcase checks that the platform theme's
 * declared values are the ones Chromium paints, and the branding suite checks
 * that a tenant's emitted values are. Both run into the same problem, so it is
 * solved once here rather than in each of them.
 */

/**
 * The platform theme's declared value for `--token` — its `:root` value
 * (§64.1), read out of the stylesheet that publishes it rather than copied
 * into a test that would then pass forever while the stylesheet drifted.
 */
export function platformThemeValue(token: string): string {
  const declared = declaredToken(":root", token);

  expect(declared, `--${token} is not declared in :root in src/app/globals.css`).toBeDefined();

  return declared!;
}

/**
 * The colour the browser would paint for a value written the way
 * `globals.css` writes it.
 *
 * The stylesheet's text cannot be compared with a painted colour directly: the
 * CSS pipeline converts `oklch()` on the way out, and a computed colour comes
 * back in the space it landed in. `color-mix` makes the browser perform that
 * conversion, which is the only conversion worth trusting here.
 */
export function asPainted(page: Page, declared: string): Promise<string> {
  return page.evaluate((value) => {
    const probe = document.createElement("span");
    probe.style.background = `color-mix(in lab, ${value} 100%, ${value})`;
    document.body.append(probe);
    const computed = getComputedStyle(probe).backgroundColor;
    probe.remove();

    return computed;
  }, declared);
}

/**
 * How far apart two colour components may be and still be the same colour.
 *
 * They are never string-identical: the stylesheet is authored in `oklch` and
 * reaches the browser converted, so the last decimal place is the build's
 * rounding rather than a different colour.
 */
const COMPONENT_TOLERANCE = 0.05;

/** The numbers in a computed colour, with `lab(38.8% ...)`-style units dropped. */
export function colourComponents(computed: string): { space: string; values: number[] } {
  const parsed = /^([a-z-]+)\((.+)\)$/.exec(computed.trim());

  expect(parsed, `not a functional colour: ${computed}`).not.toBeNull();

  return {
    space: parsed![1],
    values: parsed![2]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map((component) => Number.parseFloat(component)),
  };
}

export function expectSameColour(painted: string, expected: string, token: string): void {
  const actual = colourComponents(painted);
  const wanted = colourComponents(expected);

  expect(actual.space, `--${token} was painted in an unexpected colour space`).toBe(
    wanted.space,
  );
  expect(actual.values).toHaveLength(wanted.values.length);
  actual.values.forEach((component, index) => {
    // `toBeCloseTo` counts decimal places; the tolerance is stated once above.
    expect(component, `--${token} component ${index}`).toBeCloseTo(
      wanted.values[index],
      Math.round(-Math.log10(COMPONENT_TOLERANCE)),
    );
  });
}
