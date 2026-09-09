import type { Page } from "@playwright/test";

import {
  BRANDED_DEMO_MUNICIPALITIES,
  UNBRANDED_DEMO_MUNICIPALITY,
} from "../../src/db/seed";
import {
  PLATFORM_APPLICATION_NAME,
  PLATFORM_FAVICON_URL,
} from "../../src/modules/branding/chrome";
import { tenantBaseUrl, withPlatformPort } from "./fixtures/base-url";
import { expect, test } from "./fixtures/tenant";

/**
 * Two hostnames, two identities (PRD §17, §18, §65; stories 1, 2, 3, 5, 8,
 * 11).
 *
 * The fallbacks and the refusals are already proven pure in
 * `tests/unit/branding-chrome.test.ts`, and the row is proven to arrive with
 * the tenant in `tests/integration/tenant-resolution.test.ts`. What is left is
 * what only a browser can answer: that the seal, the name and the tab icon a
 * staff member actually sees are their own municipality's and not the
 * neighbouring one's, on the landing page and on the sign-in page they meet
 * before they authenticate.
 *
 * The expected values come from the seed the run browses, so this cannot drift
 * from the rows it asserts against.
 */

const SEEDED = BRANDED_DEMO_MUNICIPALITIES.map((demo) => ({
  hostname: withPlatformPort(demo.domain.hostname, process.env),
  municipalityName: demo.municipality.name,
  applicationName: demo.branding!.appName!,
  logoUrl: demo.branding!.logoUrl!,
  faviconUrl: demo.branding!.faviconUrl!,
  headerText: demo.branding!.headerText!,
  footerText: demo.branding!.footerText!,
}));

/**
 * The chrome's own header and footer, by landmark rather than by tag.
 *
 * `banner` and `contentinfo` are what a top-level `<header>` and `<footer>`
 * are; a `<header>` inside a page's `<main>` — which several pages have — is
 * neither. So this addresses the site chrome specifically, and a page growing
 * a header of its own cannot turn these into ambiguous locators.
 */
function chromeHeader(page: Page) {
  return page.getByRole("banner");
}

function chromeFooter(page: Page) {
  return page.getByRole("contentinfo");
}

/** The seal in the chrome, which is an image and deliberately not a heading. */
function logo(page: Page) {
  return chromeHeader(page).locator("img");
}

/** The tab icon the document declares, as generated metadata put it there. */
function faviconHref(page: Page): Promise<string | null> {
  return page.locator('link[rel="icon"]').first().getAttribute("href");
}

for (const tenant of SEEDED) {
  test.describe(tenant.hostname, () => {
    test.use({ tenantHostname: tenant.hostname });

    test("shows its own name, seal and notices in the chrome", async ({ page }) => {
      await page.goto("/");

      await expect(chromeHeader(page)).toContainText(tenant.applicationName);
      await expect(chromeHeader(page)).toContainText(tenant.headerText);
      await expect(chromeFooter(page)).toContainText(tenant.footerText);
      await expect(logo(page)).toHaveAttribute("src", tenant.logoUrl);
    });

    test("serves the seal it points at rather than a broken image", async ({ page }) => {
      await page.goto("/");

      // The attribute being right and the file being absent is a broken image
      // on every page of a municipality's portal.
      const response = await page.request.get(tenant.logoUrl);

      expect(response.status()).toBe(200);
    });

    test("titles the tab with its application name and its own favicon", async ({
      page,
    }) => {
      await page.goto("/");

      await expect(page).toHaveTitle(tenant.applicationName);
      expect(await faviconHref(page)).toBe(tenant.faviconUrl);
    });

    // A page that titles itself is appended to rather than replaced, so the
    // vendor's product name never becomes what a municipality's tab reads.
    test("keeps its name in the tab of a page that titles itself", async ({ page }) => {
      await page.goto("/design-tokens");

      await expect(page).toHaveTitle(`Design tokens · ${tenant.applicationName}`);
    });

    // Story 8, §65: a staff member can tell which portal they are signing in
    // to *before* they authenticate, so the assertion is made unauthenticated.
    test("is branded on the sign-in page, before authentication", async ({ page }) => {
      await page.goto("/sign-in");

      await expect(page).toHaveTitle(tenant.applicationName);
      await expect(chromeHeader(page)).toContainText(tenant.applicationName);
      await expect(logo(page)).toHaveAttribute("src", tenant.logoUrl);
      expect(await faviconHref(page)).toBe(tenant.faviconUrl);
    });
  });
}

test.describe("two municipalities, two subdomains", () => {
  test("show different logos, application names and favicons", async ({ browser }) => {
    expect(SEEDED.length).toBeGreaterThanOrEqual(2);

    const shown: { logo: string | null; title: string; favicon: string | null }[] = [];

    for (const tenant of SEEDED) {
      const context = await browser.newContext({
        baseURL: tenantBaseUrl(tenant.hostname),
      });
      const page = await context.newPage();

      await page.goto("/");
      shown.push({
        logo: await logo(page).getAttribute("src"),
        title: await page.title(),
        favicon: await faviconHref(page),
      });
      await context.close();
    }

    // Each is distinct across the tenants, which is the assertion: a header
    // that showed the same seal on both hostnames would still pass every
    // per-tenant test above if the seed happened to share a value.
    for (const key of ["logo", "title", "favicon"] as const) {
      expect(new Set(shown.map((entry) => entry[key])).size, key).toBe(SEEDED.length);
    }
  });
});

test.describe("a municipality with no branding row", () => {
  const unbranded = UNBRANDED_DEMO_MUNICIPALITY;

  test.use({
    tenantHostname: withPlatformPort(unbranded.domain.hostname, process.env),
  });

  test("is named by its municipality, with no seal and the platform's favicon", async ({
    page,
  }) => {
    await page.goto("/");

    await expect(page).toHaveTitle(unbranded.municipality.name);
    await expect(chromeHeader(page)).toContainText(unbranded.municipality.name);
    expect(await faviconHref(page)).toBe(PLATFORM_FAVICON_URL);

    // No broken image, and no empty chrome: the elements that would have
    // nothing in them are not rendered at all.
    await expect(logo(page)).toHaveCount(0);
    await expect(chromeFooter(page)).toHaveCount(0);
  });
});

test.describe("the platform's own hostname", () => {
  test("shows platform branding, naming no municipality", async ({ page }) => {
    await page.goto("/");

    await expect(page).toHaveTitle(PLATFORM_APPLICATION_NAME);
    await expect(chromeHeader(page)).toContainText(PLATFORM_APPLICATION_NAME);
    expect(await faviconHref(page)).toBe(PLATFORM_FAVICON_URL);
    await expect(logo(page)).toHaveCount(0);

    for (const tenant of SEEDED) {
      await expect(chromeHeader(page)).not.toContainText(tenant.applicationName);
    }
  });
});
