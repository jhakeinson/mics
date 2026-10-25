import type { Page } from "@playwright/test";

import { DEMO_CUSTOM_DOMAIN, DEMO_MUNICIPALITIES } from "../../src/db/seed";
import { tenantBaseUrl, withPlatformPort } from "./fixtures/base-url";
import { expect, test } from "./fixtures/tenant";

/**
 * A verified, active custom domain serves its municipality exactly as the
 * municipality's platform subdomain does (PRD §8.3, §12, §17, §65; ticket
 * #142, criterion 10) — the point the whole of Phase 11 exists for.
 *
 * ## What it needs
 *
 * 1. **`pnpm db:migrate && pnpm db:seed`** against the database `.env` names.
 *    The seed writes `DEMO_CUSTOM_DOMAIN` (`portal.sanroque.test`) beside San
 *    Roque's `sanroque.localhost`, already `ACTIVE` — see its docblock for why
 *    it is seeded rather than verified.
 * 2. **Nothing else.** No Clerk fixture user (both pages are reached signed
 *    out), no `/etc/hosts` entry and no Vercel credential: the hostname is
 *    resolved to 127.0.0.1 by the `--host-resolver-rules` launch argument in
 *    `playwright.config.ts`, and it carries the run's own port.
 *
 * It does **not** skip, with one exception: the test that waits for Clerk's
 * own form steps aside when the publishable key names an unreachable instance
 * (the nightly workflow's placeholder keys). Everything else — resolution,
 * branding, and the branded sign-in shell — runs everywhere. A missing seed row fails it — the custom domain then
 * answers the neutral 404 an unknown hostname gets — which is the right
 * outcome: a skipped proof of the phase's central claim would read as a green
 * one. `docs/runbooks/e2e.md` ("A tenant's custom domain") is the setup.
 */

const SAN_ROQUE = DEMO_MUNICIPALITIES.find(
  (demo) => demo.customDomain?.hostname === DEMO_CUSTOM_DOMAIN.hostname,
)!;

const SUBDOMAIN = withPlatformPort(SAN_ROQUE.domain.hostname, process.env);
const CUSTOM_DOMAIN = withPlatformPort(DEMO_CUSTOM_DOMAIN.hostname, process.env);

/**
 * Everything a visitor can see of a municipality's identity on one page: the
 * tab, the chrome's name, notices and seal, and the tab icon. Collected as one
 * record so the two hostnames are compared field by field rather than each
 * against a hand-written expectation that could agree with both by accident.
 */
async function identityOf(page: Page) {
  const header = page.getByRole("banner");

  return {
    title: await page.title(),
    header: (await header.innerText()).trim(),
    footer: (await page.getByRole("contentinfo").innerText()).trim(),
    logo: await header.locator("img").getAttribute("src"),
    favicon: await page.locator('link[rel="icon"]').first().getAttribute("href"),
  };
}

/**
 * Whether this run's Clerk instance can be reached at all.
 *
 * The nightly workflow's publishable key decodes to `clerk.mics.invalid` on
 * purpose — it holds no credential — so Clerk's script never loads there and no
 * form can mount. A publishable key is `pk_<env>_` + base64("<frontend host>$").
 */
function clerkReachable(): boolean {
  const key = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? "";
  const encoded = key.replace(/^pk_(test|live)_/, "");
  const host = Buffer.from(encoded, "base64").toString("utf8").replace(/\$$/, "");

  return host !== "" && !host.endsWith(".invalid");
}

async function visit(browser: import("@playwright/test").Browser, hostname: string, path: string) {
  const context = await browser.newContext({ baseURL: tenantBaseUrl(hostname) });
  const page = await context.newPage();
  const response = await page.goto(path);

  return { context, page, status: response?.status() };
}

test.describe(`${CUSTOM_DOMAIN} and ${SUBDOMAIN}`, () => {
  test("the custom domain resolves San Roque, and nobody else", async ({ browser }) => {
    const { context, page, status } = await visit(browser, CUSTOM_DOMAIN, "/");

    // A 200 naming the municipality, not the neutral 404: the resolver found
    // the row by `is_verified AND is_active`, on a hostname outside the root
    // domain — the `CUSTOM_DOMAIN` branch of `resolveHostname`.
    expect(status).toBe(200);
    expect(new URL(page.url()).host).toBe(CUSTOM_DOMAIN);
    await expect(
      page.getByRole("heading", { name: SAN_ROQUE.municipality.name, level: 1 }),
    ).toBeVisible();

    for (const other of DEMO_MUNICIPALITIES.filter((demo) => demo !== SAN_ROQUE)) {
      await expect(page.getByText(other.municipality.name)).toHaveCount(0);
    }

    await context.close();
  });

  for (const path of ["/", "/sign-in"]) {
    test(`serves ${path} with the same branding on both hostnames`, async ({ browser }) => {
      const subdomain = await visit(browser, SUBDOMAIN, path);
      const custom = await visit(browser, CUSTOM_DOMAIN, path);

      expect(custom.status).toBe(subdomain.status);

      const expected = await identityOf(subdomain.page);

      // Guard against comparing two empty pages: the subdomain's identity is
      // San Roque's seeded branding, so the comparison below is with
      // something.
      expect(expected.title).toBe(SAN_ROQUE.branding!.appName);
      expect(expected.logo).toBe(SAN_ROQUE.branding!.logoUrl);

      expect(await identityOf(custom.page)).toEqual(expected);

      await subdomain.context.close();
      await custom.context.close();
    });
  }

  test("offers the same sign-in form on the custom domain", async ({ browser }) => {
    // The one test here that needs Clerk itself: the branded shell above is
    // asserted everywhere, the mounted form only where Clerk can be reached.
    test.skip(!clerkReachable(), "Clerk's publishable key names an unreachable instance");

    const subdomain = await visit(browser, SUBDOMAIN, "/sign-in");
    const custom = await visit(browser, CUSTOM_DOMAIN, "/sign-in");

    // Clerk's own form, mounted by its script: the custom domain does not just
    // render the branded shell, it can actually sign somebody in from it.
    for (const { page } of [subdomain, custom]) {
      await expect(page.getByRole("textbox", { name: /email/i })).toBeVisible({
        timeout: 30_000,
      });
    }

    expect(new URL(custom.page.url()).host).toBe(CUSTOM_DOMAIN);

    await subdomain.context.close();
    await custom.context.close();
  });
});
