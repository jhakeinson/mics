import type { Browser, BrowserContext } from "@playwright/test";

import { DASHBOARD_FLAG } from "../../src/modules/dashboard/capability";
import { RESIDENT_REGISTRY_FLAG } from "../../src/modules/residents/capability";

import { expect, test } from "./fixtures/tenant";
import {
  clerkSessionConfig,
  municipalityIdFor,
  signedInAt,
  signedInAtPlatform,
  writeMunicipalityFlag,
} from "./fixtures/clerk-session";

/**
 * Tickets #116 and #120 in a browser (PRD §33, §48, §50, §52, §63, §85): the
 * municipality dashboard renders its figures, each figure opens the records it
 * counted, and a widget that fails shows its error while the rest of the page —
 * including every sibling figure — renders.
 *
 * Three claims, and each is one only a browser can make. The route handler's
 * own behaviour is `tests/integration/dashboard-metrics.test.ts`'s and is not
 * re-proved here; what this file is about is the *page* — that the figure
 * arrives on it over HTTP, that its link is one a browser can follow, and that
 * one widget's failure is contained to its own card while the header and every
 * sibling are already on screen.
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so this file
 * skips there. To run it against the Clerk development instance:
 *
 * 1. A fixture user that is a `super_admin` (§21.1, Clerk public metadata
 *    `micsPlatformRole`) and an `org:municipal_admin` of both municipalities'
 *    organizations — the platform role to write the flags, the organization
 *    role for `org:report:read` and `org:resident:read`, which are what the
 *    dashboard and the list it links to read with.
 * 2. Both municipalities seeded (`pnpm db:seed`) and attached to those Clerk
 *    organizations — the seed leaves `clerk_org_id` null, and §20 refuses a
 *    tenant that has none.
 * 3. `E2E_CLERK_USER_EMAIL`, `E2E_ENABLED_TENANT_HOSTNAME` and
 *    `E2E_DISABLED_TENANT_HOSTNAME` in `.env` or `.env.local`, and the Clerk
 *    CLI authenticated on the machine (`clerk whoami`).
 * 4. A webhook relay running beside the run, as every authenticated spec needs:
 *    `pnpm webhooks`, or `pnpm webhooks:fanout` in the main checkout when
 *    worktrees exist. The mirror's only writer is unreachable from Clerk
 *    otherwise.
 *
 * `docs/runbooks/e2e.md` is how to satisfy that list against the instance in
 * front of you — finding or creating the user with the `clerk` CLI rather than
 * reusing an id that may have gone stale.
 *
 * **Both capabilities are written by this run and both are switched back off
 * afterwards.** `dashboard` because it is what is under test; `resident_registry`
 * because the figure's link lands on §50's list, and a 404 there would read as
 * a broken link rather than as a capability this run never enabled. Written
 * through §36's administration API and never by touching `feature_flags`: the
 * rows are the integration suite's subject, and what this proves is that the
 * administration surface, the evaluation, the route gate and the render agree.
 */

/**
 * The capabilities, imported rather than spelled again: each constant exists so
 * its key has one declaration. Imported from the narrow `./capability` files and
 * not the module barrels, which would pull the database client into the harness
 * (CODING_STANDARDS 6.6 is about the browser bundle; the reason is the same).
 */
const CAPABILITY = DASHBOARD_FLAG;

/** The gated surface, and what it must show once the capability is on. */
const SURFACE = "/dashboard";
const FIGURE = "Total residents";

/** §48's two activity figures (#120), by the headings a reader sees. */
const NEW_REGISTRATIONS = "New registrations";
const RECENTLY_UPDATED = "Recently updated";

/**
 * The probe that makes one widget throw — §48's counterpart to
 * `/diagnostics?fail=render`, and the only way to observe the error boundary
 * from outside the process. See `TotalResidentsWidget`.
 */
const FAILING_WIDGET = `${SURFACE}?fail=total-residents`;

/** The same probe aimed at one of #120's widgets, so a *sibling* figure is the
 * thing observed to survive it. */
const FAILING_ACTIVITY_WIDGET = `${SURFACE}?fail=new-registrations`;

const config = clerkSessionConfig(process.env);

test.describe("the municipality dashboard", () => {
  test.skip(
    config === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL, " +
      "E2E_ENABLED_TENANT_HOSTNAME and E2E_DISABLED_TENANT_HOSTNAME " +
      "(see the header of this file). The nightly workflow holds no credential.",
  );

  /**
   * Two sign-ins, several API calls and two or three page loads is more than
   * Playwright's default 30 seconds allows for — each impersonation ticket is a
   * round trip to Clerk and back through ClerkJS. Raised rather than trimmed:
   * the journey spans two origins because §36's administration surface and a
   * tenant's pages are on different hostnames by design (§8.1, §21.4).
   */
  /**
   * Serial, and that is about shared state rather than about speed: all three
   * tests below switch capabilities on and off for the *same* municipality
   * through §36's administration API, and `fullyParallel` would let one test's
   * cleanup turn a flag off while another is still reading the surface behind
   * it. The tenant is one row; the tests have to queue for it.
   */
  test.describe.configure({ timeout: 180_000, mode: "serial" });

  /** Narrowed for the tests below; `test.skip` above is what makes it safe. */
  const session = config!;

  /**
   * Switches both capabilities on for the municipality under test, hands the
   * body the signed-in tenant context, and switches them off again afterwards.
   *
   * Off afterwards, always: both default off for every municipality
   * (CODING_STANDARDS 5.2), and a run that walked away leaving one switched on
   * would have changed the environment it was only supposed to observe — the
   * next run, or the next person to open the app, would inherit it.
   */
  async function onTheDashboard(
    browser: Browser,
    body: (tenant: BrowserContext) => Promise<void>,
  ): Promise<void> {
    const platform = await signedInAtPlatform(browser, session.actor);

    try {
      const municipalityId = await municipalityIdFor(platform, session.enabledHostname);

      for (const key of [CAPABILITY, RESIDENT_REGISTRY_FLAG]) {
        await writeMunicipalityFlag(platform, {
          key,
          municipalityId,
          environment: session.environment,
          enabled: true,
        });
      }

      const tenant = await signedInAt(browser, session.enabledHostname, session.actor);

      try {
        await body(tenant);
      } finally {
        await tenant.close();

        for (const key of [CAPABILITY, RESIDENT_REGISTRY_FLAG]) {
          await writeMunicipalityFlag(platform, {
            key,
            municipalityId,
            environment: session.environment,
            enabled: false,
          });
        }
      }
    } finally {
      await platform.close();
    }
  }

  test("renders its figure, and the figure opens the records it counted", async ({
    browser,
  }) => {
    await onTheDashboard(browser, async (tenant) => {
      const page = await tenant.newPage();
      const response = await page.goto(SURFACE);

      expect(response?.status()).toBe(200);

      const card = page.getByText(FIGURE);

      await expect(card).toBeVisible();

      // The figure itself: a number, rendered by the widget once its own read
      // returned. `toBeVisible` on the link is what waits out the suspense
      // boundary — the header was already on screen before it resolved.
      const figure = page.getByRole("link", { name: /View these residents/ });

      await expect(figure).toBeVisible();
      await expect(figure).toContainText(/\d/);

      // Clicking it lands on §50's list, at the address the pure mapping built
      // (`src/app/dashboard/metric-links.ts`). The count itself is the
      // integration suite's claim; what a browser adds is that the link is one
      // a person can follow and that what it opens is the registry.
      await figure.click();
      await page.waitForURL(/\/residents\?/);
      expect(new URL(page.url()).pathname).toBe("/residents");
    });
  });

  test("states §48's window on each activity figure, and opens it", async ({
    browser,
  }) => {
    await onTheDashboard(browser, async (tenant) => {
      const page = await tenant.newPage();

      expect((await page.goto(SURFACE))?.status()).toBe(200);

      for (const [heading, label, parameter] of [
        [NEW_REGISTRATIONS, /^Registered /, "registeredFrom"],
        [RECENTLY_UPDATED, /^Updated /, "updatedFrom"],
      ] as const) {
        // The card, by its own heading — scoped to the card rather than walked
        // to through the DOM, so the assertion survives a change of markup.
        const card = page.locator('[data-slot="card"]').filter({ hasText: heading });

        await expect(card).toHaveCount(1);

        // It says the period before the figure has resolved, and the figure
        // states the exact days it was counted between — the window is on the
        // widget rather than implied (§48).
        await expect(card).toContainText("30 days");

        const figure = card.getByRole("link", { name: label });

        await expect(figure).toBeVisible();
        await expect(figure).toContainText(/\d/);

        // And the link carries that same window into §50's list, so the number
        // and the records behind it describe one span. The equality of the two
        // totals is `tests/integration/dashboard-metrics.test.ts`'s claim; what
        // a browser adds is that the address survives a real navigation.
        const href = await figure.getAttribute("href");

        expect(new URL(href!, page.url()).searchParams.get(parameter)).toMatch(
          /^\d{4}-\d{2}-\d{2}$/,
        );
      }

      await page.getByRole("link", { name: /^Registered / }).click();
      await page.waitForURL(/\/residents\?/);
      expect(new URL(page.url()).searchParams.get("registeredFrom")).toMatch(
        /^\d{4}-\d{2}-\d{2}$/,
      );
    });
  });

  test("contains one widget's failure to its own card, leaving its siblings", async ({
    browser,
  }) => {
    await onTheDashboard(browser, async (tenant) => {
      const page = await tenant.newPage();

      await page.goto(FAILING_ACTIVITY_WIDGET);

      // The claim #116 could not make with one widget on the page: the probe
      // fails *one* card, and the figures beside it still resolve over their own
      // reads. That is what a suspense boundary and an error boundary per widget
      // buy, and no test outside a browser can observe it.
      const failedCard = page
        .locator('[data-slot="card"]')
        .filter({ hasText: "This figure could not be loaded" });

      await expect(failedCard).toHaveCount(1);
      await expect(failedCard).toContainText(NEW_REGISTRATIONS);

      await expect(page.getByRole("link", { name: /View these residents/ })).toBeVisible();
      await expect(page.getByRole("link", { name: /^Updated / })).toBeVisible();
    });
  });

  test("shows a failing widget's error while the rest of the page renders", async ({
    browser,
  }) => {
    await onTheDashboard(browser, async (tenant) => {
      const page = await tenant.newPage();

      await page.goto(FAILING_WIDGET);

      // The whole claim, in three assertions. The widget's own card says it
      // failed…
      await expect(page.getByText("This figure could not be loaded")).toBeVisible();

      // …the page around it rendered anyway, rather than being replaced by
      // `src/app/error.tsx`…
      await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

      // …and the failed card is still the card it replaced, in the same place
      // with the same heading, so the grid did not collapse around it.
      await expect(page.getByText(FIGURE)).toBeVisible();

      /*
        And the card says nothing about what threw (§85,
        CODING_STANDARDS 7.2). Asserted *within the card* rather than over the
        whole page, deliberately: a local run browses `next dev`, which streams
        the throw's message into Next's own error overlay, and that overlay is
        neither this boundary's markup nor present in the production build the
        nightly workflow browses. Scoping it to the card is what makes the
        assertion about `WidgetErrorBoundary` — which renders React's `digest`
        and never the error's `message` — rather than about the dev server.
      */
      const failedCard = page
        .locator('[data-slot="card"]')
        .filter({ hasText: "This figure could not be loaded" });

      await expect(failedCard).toHaveCount(1);
      await expect(failedCard).not.toContainText("this throw is the point");
    });
  });

  test("is absent on a municipality the rollout has not reached", async ({ browser }) => {
    const platform = await signedInAtPlatform(browser, session.actor);

    try {
      await writeMunicipalityFlag(platform, {
        key: CAPABILITY,
        municipalityId: await municipalityIdFor(platform, session.disabledHostname),
        environment: session.environment,
        enabled: false,
      });
    } finally {
      await platform.close();
    }

    const tenant = await signedInAt(browser, session.disabledHostname, session.actor);

    try {
      const page = await tenant.newPage();
      const response = await page.goto(SURFACE);

      // Absent, not disabled: the same 404 a URL naming no page at all gets,
      // and no markup for a figure anywhere in it (§33, §63).
      expect(response?.status()).toBe(404);
      await expect(page.getByText(FIGURE)).toHaveCount(0);
    } finally {
      await tenant.close();
    }
  });
});
