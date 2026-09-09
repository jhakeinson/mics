import type { Page, Route } from "@playwright/test";

import {
  BRANDED_DEMO_MUNICIPALITIES,
  UNBRANDED_DEMO_MUNICIPALITY,
} from "../../src/db/seed";
import { brandingTokenDeclarations } from "../../src/modules/branding/token-declarations";
import { DESIGN_TOKEN_NAMES } from "../../src/modules/branding/tokens";
import { tenantBaseUrl, withPlatformPort } from "./fixtures/base-url";
import { asPainted, expectSameColour, platformThemeValue } from "./fixtures/painted-colour";
import { expect, test } from "./fixtures/tenant";

/**
 * A tenant's palette in the first painted frame (PRD §64.1,
 * CODING_STANDARDS 6.4, stories 9, 10, 12).
 *
 * This is the assertion no unit or integration test can make. The emitter is
 * already proven pure in `tests/unit/branding-*`, and the resolver proven
 * against Postgres in `tests/integration/tenant-resolution.test.ts`; what is
 * left is that the colours are *there before any script runs*, which only a
 * browser can answer.
 *
 * So every palette assertion here runs with the page's own scripts blocked.
 * Hydration cannot happen, no effect can fire, and nothing but the
 * server-rendered HTML and its stylesheet decides what is painted. A palette
 * applied from a `useEffect` — the obvious approach, and the wrong one on a
 * white-labelled government portal — fails these tests rather than passing
 * them a frame late, which is the whole point of asserting it this way instead
 * of racing a screenshot against hydration.
 *
 * The expected values are computed from the seed's stored hex through the
 * application's own emitter, so this cannot drift from either the rows it
 * browses or the conversion it asserts (story 14).
 */

/** The palette the browser has to be painting, keyed as the tokens are. */
function expectedDeclarations(
  branding: (typeof BRANDED_DEMO_MUNICIPALITIES)[number]["branding"],
): Record<string, string> {
  const emitted = brandingTokenDeclarations(branding ?? {});

  if (!emitted.ok) {
    throw new Error(
      `the seed carries a palette the emitter refuses: ${JSON.stringify(emitted.refusals)}`,
    );
  }

  return { ...emitted.declarations };
}

const SEEDED = BRANDED_DEMO_MUNICIPALITIES.map((demo) => ({
  hostname: withPlatformPort(demo.domain.hostname, process.env),
  name: demo.municipality.name,
  declarations: expectedDeclarations(demo.branding),
}));

/**
 * Nothing the page asked for runs. Route-level rather than
 * `javaScriptEnabled: false`, which would also disable `page.evaluate` and
 * leave nothing able to read a computed style.
 *
 * The stylesheet still arrives: Next links it from the document, so the
 * platform theme's `:root` values are in effect and a token that is *not*
 * overridden falls back to them — which is what the unbranded cases below
 * assert.
 */
async function blockScripts(page: Page): Promise<void> {
  await page.route("**/*", (route: Route) =>
    route.request().resourceType() === "script" ? route.abort() : route.continue(),
  );
}

/**
 * The colour `--token` actually paints on this page, resolved the way a
 * component resolves it.
 *
 * Painted rather than read: `getComputedStyle().getPropertyValue("--x")`
 * returns the token's *text*, and Chromium returns it converted for a property
 * Tailwind registered with `@property` and verbatim for one it did not — so
 * the same assertion would compare `lab()` against `oklch()` for one token and
 * text against text for the next. Painting both sides puts them through one
 * pipeline.
 */
function paintedToken(page: Page, token: string): Promise<string> {
  return asPainted(page, `var(--${token})`);
}

/** The `--token` the layout root declares inline, if it declares one at all. */
function tokenDeclaredInline(page: Page, token: string): Promise<string> {
  return page.evaluate(
    (name) => document.documentElement.style.getPropertyValue(name).trim(),
    `--${token}`,
  );
}

/**
 * The colour a real component resolves through the token, rather than the
 * token's own text. `--primary` being right and the button still being blue
 * would mean the palette had reached the root and nothing else.
 */
async function paintedPrimary(page: Page): Promise<string> {
  const computed = await page
    .getByRole("link", { name: "Design tokens" })
    .evaluate((node) => getComputedStyle(node).backgroundColor);

  // Put back through the same conversion as every expected value: a computed
  // background comes back in whichever space the declaration was authored in,
  // and only one of the two sides having been converted is what makes an
  // otherwise identical colour compare unequal.
  return asPainted(page, computed);
}

for (const tenant of SEEDED) {
  test.describe(tenant.hostname, () => {
    test.use({ tenantHostname: tenant.hostname });

    test("serves its palette in the HTML, before any script", async ({ page }) => {
      const response = await page.goto("/");
      const html = (await response?.text()) ?? "";
      const root = /<html[^>]*>/.exec(html)?.[0] ?? "";

      // Every token in the contract, in the markup the server sent. A partial
      // emission leaves the rest of the page on the platform theme, which
      // reads as a design bug rather than a missing token.
      for (const token of DESIGN_TOKEN_NAMES) {
        expect(root, `--${token} is not on the layout root`).toContain(
          `--${token}:${tenant.declarations[`--${token}`]}`,
        );
      }
    });

    test("paints its palette with hydration prevented", async ({ page }) => {
      await blockScripts(page);
      await page.goto("/");

      // The heading proves the document rendered rather than merely responded,
      // and it rendered without its scripts.
      await expect(page.getByRole("heading", { name: tenant.name, level: 1 })).toBeVisible();

      for (const token of DESIGN_TOKEN_NAMES) {
        expectSameColour(
          await paintedToken(page, token),
          await asPainted(page, tenant.declarations[`--${token}`]!),
          token,
        );
      }

      // And a component resolved its colour through the token, which is the
      // mechanism §64.1 buys with one declaration on the root.
      expect(await paintedPrimary(page)).not.toBe(
        await asPainted(page, platformThemeValue("primary")),
      );
      expectSameColour(
        await paintedPrimary(page),
        await asPainted(page, tenant.declarations["--primary"]!),
        "primary",
      );
    });
  });
}

test.describe("two municipalities, two subdomains", () => {
  test("paint different palettes, neither of them the platform's", async ({ browser }) => {
    expect(SEEDED.length).toBeGreaterThanOrEqual(2);

    const painted: string[] = [];

    for (const tenant of SEEDED) {
      const context = await browser.newContext({
        baseURL: tenantBaseUrl(tenant.hostname),
      });
      const page = await context.newPage();

      await blockScripts(page);
      await page.goto("/");
      painted.push(await paintedPrimary(page));
      // The platform theme is nobody's brand: a tenant painting it would mean
      // the emission had silently not happened.
      expect(painted.at(-1)).not.toBe(
        await asPainted(page, platformThemeValue("primary")),
      );
      await context.close();
    }

    expect(new Set(painted).size).toBe(SEEDED.length);
  });
});

test.describe("a municipality with no branding row", () => {
  const unbranded = UNBRANDED_DEMO_MUNICIPALITY;

  // The seed's own integration test pins that this tenant exists; here it only
  // has to be found, because a fixture that had acquired a palette would make
  // this whole describe assert nothing.
  test.skip(unbranded === undefined, "the seed carries no unbranded municipality");
  test.use({
    tenantHostname: withPlatformPort(unbranded?.domain.hostname ?? "", process.env),
  });

  test("renders the platform theme rather than unstyled markup", async ({ page }) => {
    await blockScripts(page);
    await page.goto("/");

    await expect(
      page.getByRole("heading", { name: unbranded!.municipality.name, level: 1 }),
    ).toBeVisible();

    // Nothing inline, so `:root` decides — which is the platform theme. The
    // absence is the mechanism, not an implementation detail: a tenant default
    // written into the style attribute would have to be migrated every time
    // the platform theme changed.
    for (const token of DESIGN_TOKEN_NAMES) {
      expect(await tokenDeclaredInline(page, token), `--${token}`).toBe("");
    }

    // Styled, not merely unbranded: the platform theme's own values are the
    // ones in effect, and a component is painting one of them.
    for (const token of ["primary", "background", "border"]) {
      expectSameColour(
        await paintedToken(page, token),
        await asPainted(page, platformThemeValue(token)),
        token,
      );
    }

    expectSameColour(
      await paintedPrimary(page),
      await asPainted(page, platformThemeValue("primary")),
      "primary",
    );
  });
});

test.describe("the platform's own hostname", () => {
  test("renders the platform theme, naming no tenant's palette", async ({ page }) => {
    await blockScripts(page);
    await page.goto("/");

    for (const token of DESIGN_TOKEN_NAMES) {
      expect(await tokenDeclaredInline(page, token), `--${token}`).toBe("");
    }

    for (const tenant of SEEDED) {
      expect(await paintedPrimary(page)).not.toBe(
        await asPainted(page, tenant.declarations["--primary"]!),
      );
    }
  });
});
