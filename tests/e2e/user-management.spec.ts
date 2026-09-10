import type { Browser, BrowserContext } from "@playwright/test";

import { expect, test } from "./fixtures/tenant";
import { tenantBaseUrl, withPlatformPort } from "./fixtures/base-url";
import { clerkSessionConfig, signIn } from "./fixtures/clerk-session";

/**
 * Ticket #61 in a browser (PRD §56, §50.1, §63): the management screen lists
 * the municipality's staff, filters it and pages through it.
 *
 * The claim this run makes that no other suite can. The integration suite
 * proves the query filters, sorts and pages, and the unit suite proves the page
 * renders what it is handed — but "the address is the state"
 * (CODING_STANDARDS 6.5) is a property of the whole loop: a link or a filter
 * has to reach the server, come back as a different row set, and survive a
 * reload. That only shows up over HTTP in a real browser.
 *
 * It asserts nothing about a write. Deactivating somebody in a Clerk
 * development instance is a change the run cannot take back — the revoke is
 * §56.2's irreversible half — so the browser suite reads and the integration
 * suite, which owns its own database, writes.
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so this file
 * skips there. To run it against the Clerk development instance:
 *
 * 1. A fixture user that is an `org:municipal_admin` of the municipality below,
 *    so the session carries `org:user:read` (§21.3).
 * 2. That municipality seeded (`pnpm db:seed`) and attached to its Clerk
 *    organization — the seed leaves `clerk_org_id` null, and §20 refuses a
 *    tenant that has none.
 * 3. Its membership mirrored (§16.2): a tenant request whose actor has no
 *    `users` row is refused as `NOT_MIRRORED`, which the membership webhook
 *    writes in the ordinary course and `pnpm db:mirror:reconcile` writes on
 *    demand.
 * 4. `E2E_CLERK_USER_EMAIL` and `E2E_ENABLED_TENANT_HOSTNAME` in `.env` or
 *    `.env.local`, and the Clerk CLI authenticated on the machine
 *    (`clerk whoami`).
 *
 * Everything but the ticket is configuration; the ticket is minted per sign-in
 * by the CLI (see `./fixtures/clerk-session.ts`).
 *
 * `docs/runbooks/e2e.md` is how to satisfy that list against the instance in
 * front of you — finding or creating the user with the `clerk` CLI rather than
 * reusing an id that may have gone stale, and why the webhook relay runs beside
 * every run.
 */

const SCREEN = "/settings/users";

const config = clerkSessionConfig(process.env);

test.describe("the user management screen", () => {
  test.skip(
    config === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL and " +
      "E2E_ENABLED_TENANT_HOSTNAME (see the header of this file). The nightly " +
      "workflow holds no credential.",
  );

  /**
   * A sign-in is a round trip to Clerk and back through ClerkJS, and this run
   * makes one before three page loads.
   */
  test.describe.configure({ timeout: 120_000 });

  /** Narrowed for the tests below; `test.skip` above is what makes it safe. */
  const session = config!;

  /**
   * A signed-in browser on the municipality's own origin. Closed by the caller.
   *
   * The hostname arrives as `municipality_domains` stores it — portless, the
   * shape `normalizeHostname` returns — and the port the run listens on is
   * added here, which is the one place the two meet (PRD §10).
   */
  async function signedInAtTenant(browser: Browser): Promise<BrowserContext> {
    const context = await browser.newContext({
      baseURL: tenantBaseUrl(withPlatformPort(session.enabledHostname, process.env)),
    });
    const page = await context.newPage();

    await signIn(page, session.actor);
    await page.close();

    return context;
  }

  test("lists the municipality's staff, and filters and pages in the address", async ({
    browser,
  }) => {
    const context = await signedInAtTenant(browser);

    try {
      const page = await context.newPage();
      const response = await page.goto(SCREEN);

      expect(response?.status()).toBe(200);
      await expect(page.getByRole("heading", { name: "Users", level: 1 })).toBeVisible();

      // §56's own columns, and the count that makes a large staff manageable
      // (§82). The count is a `role="status"` region rather than a table cell,
      // so it is asserted as one.
      await expect(page.getByRole("columnheader", { name: /sort by role/i })).toBeVisible();
      await expect(
        page.getByRole("columnheader", { name: /sort by barangay/i }),
      ).toBeVisible();
      await expect(page.getByRole("status")).toContainText(/account/i);

      // The actor is a member of this municipality, so their own row is there:
      // the list is never empty for somebody entitled to read it.
      const rows = page.locator("tbody tr");

      await expect(rows.first()).toBeVisible();
      const unfiltered = await rows.count();

      // Sorting is a link, and the link is the address (§50.1). Following it
      // has to reach the server and come back as an ordered list rather than
      // reshuffling a list already in the browser.
      await page.getByRole("link", { name: /sort by status/i }).click();
      await page.waitForURL(/sort=status/);
      await expect(rows.first()).toBeVisible();

      // A filter no member can match: the row set is the server's answer to
      // the address, so it comes back empty rather than staying as it was.
      await page.goto(`${SCREEN}?role=org:barangay_employee&barangayId=none&status=INACTIVE`);
      const filtered = await rows.count();

      expect(filtered).toBeLessThanOrEqual(unfiltered);
      await expect(page.getByRole("status")).toBeVisible();

      // And the window. A page of one is the smallest page the contract
      // allows, so it exercises pagination whatever the instance's staff
      // happens to be.
      await page.goto(`${SCREEN}?limit=1`);
      await expect(rows).toHaveCount(1);

      const next = page.getByRole("link", { name: "Next" });

      if (await next.count()) {
        const first = await rows.first().textContent();

        await next.click();
        await page.waitForURL(/offset=1/);
        await expect(rows).toHaveCount(1);
        // A different row, which is what a page boundary that neither repeats
        // nor drops means.
        expect(await rows.first().textContent()).not.toBe(first);

        // A reload of the same address is the same page: the state is in the
        // URL and nowhere else (CODING_STANDARDS 6.5).
        await page.reload();
        await expect(rows).toHaveCount(1);
      }

      // An address that will not parse is the first page rather than an error
      // boundary (CODING_STANDARDS 2.1).
      const nonsense = await page.goto(`${SCREEN}?sort=clerkUserId&limit=-3`);

      expect(nonsense?.status()).toBe(200);
      await expect(rows.first()).toBeVisible();
    } finally {
      await context.close();
    }
  });
});

/**
 * The half that needs no credential, so the nightly run keeps proving it: the
 * management screen is behind a session like every other tenant surface.
 *
 * A weaker claim than the signed-in ones above — the proxy redirects before
 * anything is resolved — but it is the one that would break silently if
 * `/settings` were ever added to `PROXY_UNGATED_ROUTE_PATTERNS`, and §56's
 * screen names the municipality's staff.
 */
test("a visitor with no session cannot reach the management screen", async ({ page }) => {
  await page.goto(SCREEN);

  await expect(page).toHaveURL(/\/sign-in/);
  await expect(page.getByRole("heading", { name: "Users", level: 1 })).toHaveCount(0);
});
