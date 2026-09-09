import type { Page } from "@playwright/test";

import { asPainted, expectSameColour, platformThemeValue } from "./fixtures/painted-colour";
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
