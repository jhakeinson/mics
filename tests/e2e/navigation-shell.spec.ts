import type { BrowserContext } from "@playwright/test";

import { DEMO_MUNICIPALITIES } from "../../src/db/seed";
import { signedInAt, signedInAtPlatform } from "./fixtures/clerk-session";
import { expect, test } from "./fixtures/tenant";

/**
 * The navigation shell, driven across public, tenant and platform views
 * (PRD §17.2, §21.3, §21.4, §63; ticket #45).
 *
 * ## What it needs
 *
 * 1. **Public check** — needs no Clerk account and never skips, so it runs in
 *    the secretless nightly workflow too.
 * 2. **Tenant administrator and platform checks** — `E2E_CLERK_USER_EMAIL`
 *    naming an account that is both a `super_admin` (§21.1) and an
 *    `org:municipal_admin` of the tenant hostname (`E2E_ENABLED_TENANT_HOSTNAME`,
 *    defaulting to San Roque's seeded platform subdomain), mirrored in `users`.
 * 3. **Barangay employee check** — `E2E_BARANGAY_CLERK_USER_EMAIL` naming an
 *    `org:barangay_employee` of the same municipality with a `barangay_id` in
 *    its `users` mirror row.
 * 4. A webhook relay running beside the run (`docs/runbooks/e2e.md` §4).
 */

const ADMIN = process.env.E2E_CLERK_USER_EMAIL || process.env.E2E_CLERK_USER_ID;
const BARANGAY_CLERK = process.env.E2E_BARANGAY_CLERK_USER_EMAIL;
const TENANT_HOSTNAME =
  process.env.E2E_ENABLED_TENANT_HOSTNAME ?? DEMO_MUNICIPALITIES[0]!.domain.hostname;

test.describe("public routes render no navigation shell", () => {
  test("omits both navigation landmarks for an unauthenticated visitor", async ({ page }) => {
    await page.goto("/design-tokens");

    await expect(page.getByRole("navigation", { name: "Municipal navigation" })).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Platform navigation" })).toHaveCount(0);
  });
});

test.describe("tenant navigation shell for a municipal administrator", () => {
  test.skip(!ADMIN, "E2E_CLERK_USER_EMAIL is unset; see docs/runbooks/e2e.md");

  let context: BrowserContext;

  test.beforeAll(async ({ browser }) => {
    context = await signedInAt(browser, TENANT_HOSTNAME, ADMIN!);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("reaches Branding first in Settings, tracks aria-current, and never mixes platform entries", async () => {
    const page = await context.newPage();

    await page.goto("/audit");

    const nav = page.getByRole("navigation", { name: "Municipal navigation" });

    await expect(nav).toBeVisible();
    await expect(nav.getByText("Workspace", { exact: true })).toBeVisible();
    await expect(nav.getByText("Settings", { exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Audit trail", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // Register resident is barangay-scoped only; municipal admin never sees it.
    await expect(nav.getByRole("link", { name: "Register resident" })).toHaveCount(0);
    // Platform entries never appear on a tenant hostname even for a super_admin (§21.4).
    await expect(nav.getByRole("link", { name: "Municipalities" })).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Platform navigation" })).toHaveCount(0);

    // Navigate to Branding — the shell's first Settings entry.
    const brandingLink = nav.getByRole("link", { name: "Branding", exact: true });

    await brandingLink.click();
    await expect(page).toHaveURL(/\/settings\/branding$/);
    await expect(page.getByRole("heading", { name: "Branding", level: 1 })).toBeVisible();
    await expect(brandingLink).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);

    // Navigate to Domains and confirm active indicator moves cleanly.
    const domainsLink = nav.getByRole("link", { name: "Domains", exact: true });

    await domainsLink.click();
    await expect(page).toHaveURL(/\/settings\/domains$/);
    await expect(domainsLink).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);

    await page.close();
  });

  test("toggles the navigation drawer on narrow viewports", async () => {
    const page = await context.newPage();

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/settings/branding");

    const nav = page.getByRole("navigation", { name: "Municipal navigation" });
    const toggle = nav.getByRole("button", { name: "Menu" });

    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    await toggle.click();
    await expect(nav.getByRole("button", { name: "Close menu" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    const auditLink = nav.getByRole("link", { name: "Audit trail", exact: true });

    await expect(auditLink).toBeVisible();
    await auditLink.click();
    await expect(page).toHaveURL(/\/audit$/);
    await expect(nav.getByRole("button", { name: "Menu" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    await page.close();
  });
});

test.describe("tenant navigation shell for a barangay employee", () => {
  test.skip(
    !BARANGAY_CLERK,
    "E2E_BARANGAY_CLERK_USER_EMAIL is unset; see docs/runbooks/e2e.md",
  );

  test("omits the Settings section and every Settings entry", async ({ browser }) => {
    const context = await signedInAt(browser, TENANT_HOSTNAME, BARANGAY_CLERK!);
    const page = await context.newPage();

    await page.goto("/reports");

    const nav = page.getByRole("navigation", { name: "Municipal navigation" });

    await expect(nav).toBeVisible();
    await expect(nav.getByText("Workspace", { exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Reports", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(nav.getByText("Settings", { exact: true })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Branding" })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Audit trail" })).toHaveCount(0);

    await context.close();
  });
});

test.describe("platform navigation shell for a super_admin", () => {
  test.skip(!ADMIN, "E2E_CLERK_USER_EMAIL is unset; see docs/runbooks/e2e.md");

  test("shows only Platform navigation entries on the platform hostname", async ({ browser }) => {
    const context = await signedInAtPlatform(browser, ADMIN!);
    const page = await context.newPage();

    await page.goto("/platform/municipalities");

    const nav = page.getByRole("navigation", { name: "Platform navigation" });

    await expect(nav).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Municipal navigation" })).toHaveCount(0);
    await expect(nav.getByText("Platform", { exact: true })).toBeVisible();
    await expect(
      nav.getByRole("link", { name: "Municipalities", exact: true }),
    ).toHaveAttribute("aria-current", "page");

    // Tenant links never leak onto the platform shell.
    await expect(nav.getByRole("link", { name: "Branding" })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Residents" })).toHaveCount(0);

    const domainsLink = nav.getByRole("link", { name: "Domains", exact: true });

    await domainsLink.click();
    await expect(page).toHaveURL(/\/platform\/domains$/);
    await expect(domainsLink).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);

    await context.close();
  });
});
