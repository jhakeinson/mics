import { randomBytes } from "node:crypto";

import type { BrowserContext, Page } from "@playwright/test";

import { DEMO_CUSTOM_DOMAIN, DEMO_MUNICIPALITIES } from "../../src/db/seed";
import { signedInAt, signedInAtPlatform } from "./fixtures/clerk-session";
import { expect, test } from "./fixtures/tenant";

/**
 * The domain screens, driven by an administrator (PRD §12, §87; ticket #142,
 * criteria 1–4, 7–9).
 *
 * ## What it needs
 *
 * 1. **`pnpm db:migrate && pnpm db:seed`**, for San Roque's verified, active
 *    `DEMO_CUSTOM_DOMAIN` — the "verified one" — beside its platform subdomain.
 * 2. **`E2E_CLERK_USER_EMAIL`**: an account that is **both** an
 *    `org:municipal_admin` of San Roque's organization, **mirrored** into the
 *    `users` table of the database `.env` names, **and** a `super_admin`
 *    (§21.1) for the platform register. The same fixture account
 *    `feature-flag-gating.spec.ts` uses satisfies both.
 * 3. **San Roque linked to its organization** (`clerk_org_id` set) — §20
 *    refuses a tenant that has none.
 * 4. A relay beside the run, as for every run (`docs/runbooks/e2e.md` §4).
 *
 * **It skips — it does not fail — when `E2E_CLERK_USER_EMAIL` is unset**,
 * which is the nightly workflow (it holds no credential) and an unconfigured
 * local run. A skip proves nothing: read the summary's `skipped` count.
 * `docs/runbooks/e2e.md` ("A tenant's custom domain") is the setup.
 *
 * **The pending domain is minted per run**, under RFC 2606's `.test`, so the
 * first re-check of it always performs a lookup — a seeded pending row would
 * be inside the minimum interval for a minute after every run, and the second
 * of two back-to-back runs would assert on a refusal. Nothing can publish a
 * record in a reserved zone, so the lookup always fails, which is exactly the
 * pending-with-a-reason state the screen has to render. The run removes the
 * domain afterwards; the row is retained, as #141 retains every removed one,
 * and lists under "Removed".
 */

const ACTOR = process.env.E2E_CLERK_USER_EMAIL;

const SAN_ROQUE = DEMO_MUNICIPALITIES.find(
  (demo) => demo.customDomain?.hostname === DEMO_CUSTOM_DOMAIN.hostname,
)!;

test.skip(!ACTOR, "E2E_CLERK_USER_EMAIL is unset; see docs/runbooks/e2e.md");

/** The card the screen renders for one hostname, by its accessible name. */
function card(page: Page, hostname: string) {
  return page.getByRole("list", { name: "Domains" }).getByLabel(hostname, { exact: true });
}

test.describe("a municipality's domain settings", () => {
  let context: BrowserContext;

  test.beforeAll(async ({ browser }) => {
    context = await signedInAt(browser, SAN_ROQUE.domain.hostname, ACTOR!);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("shows a pending domain and a verified one, and re-checks the pending one", async () => {
    const page = await context.newPage();
    const pending = `e2e-${randomBytes(4).toString("hex")}.sanroque.test`;

    await page.goto("/settings/domains");
    await expect(page.getByRole("heading", { name: "Domains", level: 1 })).toBeVisible();

    // The platform subdomain is what it is (criterion 8), and it is the
    // primary — visibly (criterion 5).
    const subdomain = card(page, SAN_ROQUE.domain.hostname);

    await expect(subdomain).toContainText("Platform subdomain");
    await expect(subdomain).toContainText("Primary");
    await expect(subdomain).not.toContainText("Awaiting DNS verification");

    // The verified one: seeded active, so it is serving.
    const verified = card(page, DEMO_CUSTOM_DOMAIN.hostname);

    await expect(verified).toContainText("Serving");

    // The pending one, registered through the screen.
    await page.getByLabel("Hostname").fill(pending);
    await page.getByRole("button", { name: "Add domain" }).click();

    const row = card(page, pending);

    await expect(row).toContainText("Awaiting DNS verification");
    await expect(row).toContainText("Not checked yet");
    // Criterion 2: the records, for a subdomain of `sanroque.test` — the TXT at
    // the zone-relative `_vercel.<label>` and a CNAME, not an apex A record.
    const label = pending.split(".")[0]!;

    await expect(row.getByText(`_vercel.${label}`, { exact: true })).toBeVisible();
    await expect(row.getByRole("cell", { name: "CNAME", exact: true })).toBeVisible();
    await expect(row.getByRole("button", { name: /^Copy TXT value/ })).toBeVisible();

    // Criterion 3: the re-check runs and the state moves, with no reload.
    await row.getByRole("button", { name: "Check again" }).click();
    await expect(row).toContainText("Last checked", { timeout: 30_000 });
    await expect(row).toContainText("Last check:");

    // A second press inside the minimum interval is explained, not ignored.
    await row.getByRole("button", { name: "Check again" }).click();
    await expect(row.getByRole("status")).toContainText("so it was not checked again");

    // And a fresh render reads the committed row, not the page's first read.
    await page.reload();
    await expect(card(page, pending)).toContainText("Last checked");

    // Leave nothing serving or pending behind: remove it (criterion 5's other
    // control). The row is retained, and lists as removed.
    await card(page, pending).getByRole("button", { name: "Remove" }).click();
    await page.getByRole("button", { name: "Remove domain" }).click();
    await expect(card(page, pending)).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Removed domains" })).toContainText(pending);

    await page.close();
  });
});

test.describe("the platform's domain register", () => {
  test("lists every municipality's domains with their state, for a super_admin", async ({
    browser,
  }) => {
    const context = await signedInAtPlatform(browser, ACTOR!);
    const page = await context.newPage();

    await page.goto("/platform/domains");

    const register = page.getByRole("table", { name: "Domain register" });

    await expect(register.getByRole("row", { name: DEMO_CUSTOM_DOMAIN.hostname })).toContainText(
      "Serving",
    );

    for (const demo of DEMO_MUNICIPALITIES) {
      const row = register.getByRole("row", { name: demo.domain.hostname, exact: true });

      await expect(row).toContainText(demo.municipality.name);
      // Criterion 8: a platform subdomain, not an unverified custom domain.
      await expect(row).toContainText("Platform subdomain");
      await expect(row).not.toContainText("Awaiting DNS verification");
    }

    await context.close();
  });

  test("is refused to an organization member on a tenant's hostname", async ({ browser }) => {
    // The same account, as San Roque's municipal administrator: §21.4 refuses a
    // request carrying a tenant before the platform grant is consulted.
    const context = await signedInAt(browser, SAN_ROQUE.domain.hostname, ACTOR!);
    const page = await context.newPage();

    await page.goto("/platform/domains");

    await expect(page.getByText("This page is not available")).toBeVisible();
    await expect(page.getByRole("table", { name: "Domain register" })).toHaveCount(0);

    await context.close();
  });
});
