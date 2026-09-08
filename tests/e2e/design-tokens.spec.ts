import type { Page } from "@playwright/test";

import { declaredToken } from "../helpers/design-tokens-css";
import { expect, test } from "./fixtures/tenant";

/**
 * The smoke test for the browser seam.
 *
 * It asserts the one thing no unit or integration test can: that a colour
 * declared as a design token (§17.2) is the colour a browser actually paints,
 * and that overriding the tokens on a wrapping element repaints everything
 * under it without a component knowing (§64.1). That mechanism is the whole of
 * what Phase 3's tenant branding has to do.
 */

/** Tokens the showcase paints directly: a surface, the page ground, and a line. */
const TOKENS = ["primary", "background", "border"] as const;

/**
 * How far apart two colour components may be and still be the same colour.
 *
 * They are never string-identical: the stylesheet is authored in `oklch` and
 * reaches the browser converted, so the last decimal place is the build's
 * rounding rather than a different colour.
 */
const COMPONENT_TOLERANCE = 0.05;

/** The numbers in a computed colour, with `lab(38.8% ...)`-style units dropped. */
function colourComponents(computed: string): { space: string; values: number[] } {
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

/**
 * The colour the browser would paint for a value written the way
 * `globals.css` writes it.
 *
 * The stylesheet's text cannot be compared with a painted colour directly:
 * the CSS pipeline converts `oklch()` on the way out, and a computed colour
 * comes back in the space it landed in. `color-mix` makes the browser perform
 * that conversion, which is the only conversion worth trusting here.
 */
function asPainted(page: Page, declared: string): Promise<string> {
  return page.evaluate((value) => {
    const probe = document.createElement("span");
    probe.style.background = `color-mix(in lab, ${value} 100%, ${value})`;
    document.body.append(probe);
    const computed = getComputedStyle(probe).backgroundColor;
    probe.remove();

    return computed;
  }, declared);
}

function expectSameColour(painted: string, expected: string, token: string): void {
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

/** The platform theme's declared value for `--token` — its `:root` value (§64.1). */
function platformThemeValue(token: string): string {
  const declared = declaredToken(":root", token);

  expect(declared, `--${token} is not declared in :root in src/app/globals.css`).toBeDefined();
  return declared!;
}

/** The swatch the showcase renders for `--token`, inside one of its sections. */
function swatch(page: Page, heading: string, token: string) {
  return page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: heading }) })
    .locator("li")
    .filter({ has: page.getByText(`--${token}`, { exact: true }) })
    .locator("span")
    .first();
}

const PLATFORM_SECTION = "Platform theme";
const TENANT_SECTION = "A tenant override on this wrapper";

test.describe("the design token showcase", () => {
  test("paints the platform theme's declared colours", async ({ page, tenantHostname }) => {
    await page.goto("/design-tokens");

    // The fixture supplied the origin, and a bare path resolved against it —
    // which is what lets a Phase 2 isolation test change one
    // `test.use({ tenantHostname })` line and replay a journey against
    // another municipality.
    expect(new URL(page.url()).host).toBe(tenantHostname);
    await expect(page.getByRole("heading", { name: "Design tokens", level: 1 })).toBeVisible();

    for (const token of TOKENS) {
      const element = swatch(page, PLATFORM_SECTION, token);

      await expect(element).toBeVisible();
      expectSameColour(
        await element.evaluate((node) => getComputedStyle(node).backgroundColor),
        await asPainted(page, platformThemeValue(token)),
        token,
      );
    }
  });

  test("repaints a subtree from an override on its wrapper alone", async ({ page }) => {
    await page.goto("/design-tokens");

    const primaryOf = (heading: string) =>
      swatch(page, heading, "primary").evaluate(
        (node) => getComputedStyle(node).backgroundColor,
      );

    // The same markup, one wrapper apart. If these matched, the tokens would
    // be decoration and a tenant's palette could never reach a component
    // (CODING_STANDARDS 6.2).
    expect(await primaryOf(TENANT_SECTION)).not.toBe(await primaryOf(PLATFORM_SECTION));
  });
});
