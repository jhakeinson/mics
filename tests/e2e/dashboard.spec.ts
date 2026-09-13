import type { Browser, BrowserContext } from "@playwright/test";

import { DASHBOARD_FLAG } from "../../src/modules/dashboard/capability";
import { DUPLICATE_DETECTION_FLAG } from "../../src/modules/duplicates/capability";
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
 * Tickets #116 and #121 in a browser (PRD §33, §44, §47, §48, §50, §63, §85):
 * the municipality dashboard renders its figures, each figure opens the records
 * it counted, a widget that fails shows its error while the rest of the page
 * renders, and a widget whose capability this municipality lacks is not on the
 * page at all.
 *
 * Four claims, and each is one only a browser can make. The route handlers'
 * own behaviour is `tests/integration/dashboard-metrics.test.ts`'s and is not
 * re-proved here; what this file is about is the *page* — that the figures
 * arrive on it over HTTP, that their links are ones a browser can follow, that
 * one widget's failure is contained to its own card while the header and every
 * sibling are already on screen, and that withdrawing one widget's capability
 * removes that card and leaves the rest of the page working.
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
 * **Three capabilities are written by this run and all three are switched back
 * off afterwards.** `dashboard` because it is what is under test;
 * `resident_registry` because two figures' links land on §50's list, and a 404
 * there would read as a broken link rather than as a capability this run never
 * enabled; `duplicate_detection` because it is what decides whether the
 * potential-duplicates widget is on the page at all (#121), and because the
 * figure's link lands on §44's queue. Written through §36's administration API
 * and never by touching `feature_flags`: the rows are the integration suite's
 * subject, and what this proves is that the administration surface, the
 * evaluation, the route gate and the render agree.
 */

/**
 * The capabilities, imported rather than spelled again: each constant exists so
 * its key has one declaration. Imported from the narrow `./capability` files and
 * not the module barrels, which would pull the database client into the harness
 * (CODING_STANDARDS 6.6 is about the browser bundle; the reason is the same).
 */
const CAPABILITY = DASHBOARD_FLAG;

/**
 * Everything this run switches on for the municipality under test. The
 * dashboard itself, the registry two of its figures link at, and §44's
 * detection — which gates the third widget and owns the queue it links at.
 */
const CAPABILITIES = [CAPABILITY, RESIDENT_REGISTRY_FLAG, DUPLICATE_DETECTION_FLAG];

/** The gated surface, and what it must show once the capability is on. */
const SURFACE = "/dashboard";
const FIGURE = "Total residents";

/**
 * #121's two figures, by the headings a reader sees: one ungated and one behind
 * `duplicate_detection`. Spelled here rather than imported, deliberately — the
 * constants are the *page's* copy, and a test asserting on them would pass a
 * rename that changed what is on screen.
 */
const ARCHIVED_FIGURE = "Archived records";
const DUPLICATES_FIGURE = "Potential duplicates";

/**
 * The probe that makes one widget throw — §48's counterpart to
 * `/diagnostics?fail=render`, and the only way to observe the error boundary
 * from outside the process. See `TotalResidentsWidget`.
 */
const FAILING_WIDGET = `${SURFACE}?fail=total-residents`;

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
   * Serial, and that is about shared state rather than about speed: every test
   * below switches capabilities on and off for the *same* municipality
   * through §36's administration API, and `fullyParallel` would let one test's
   * cleanup turn a flag off while another is still reading the surface behind
   * it. The tenant is one row; the tests have to queue for it.
   */
  test.describe.configure({ timeout: 180_000, mode: "serial" });

  /** Narrowed for the tests below; `test.skip` above is what makes it safe. */
  const session = config!;

  /**
   * Switches this run's capabilities on for the municipality under test, hands
   * the body the signed-in tenant context, and switches them off again
   * afterwards.
   *
   * Off afterwards, always — including the ones `withheld` never turned on, so
   * a previous run that failed mid-body cannot leave one enabled for the next.
   * Every key defaults off for every municipality (CODING_STANDARDS 5.2), and a
   * run that walked away leaving one switched on would have changed the
   * environment it was only supposed to observe.
   */
  async function onTheDashboard(
    browser: Browser,
    body: (tenant: BrowserContext) => Promise<void>,
    /** Capabilities to leave *off* for this run — #121's gating test uses it. */
    withheld: readonly string[] = [],
  ): Promise<void> {
    const platform = await signedInAtPlatform(browser, session.actor);

    try {
      const municipalityId = await municipalityIdFor(platform, session.enabledHostname);

      for (const key of CAPABILITIES) {
        await writeMunicipalityFlag(platform, {
          key,
          municipalityId,
          environment: session.environment,
          enabled: !withheld.includes(key),
        });
      }

      const tenant = await signedInAt(browser, session.enabledHostname, session.actor);

      try {
        await body(tenant);
      } finally {
        await tenant.close();

        for (const key of CAPABILITIES) {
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

  test("renders #121's two figures, each opening what it counted", async ({
    browser,
  }) => {
    await onTheDashboard(browser, async (tenant) => {
      const page = await tenant.newPage();

      await page.goto(SURFACE);

      // Both cards are there, beside the population figure, each with a
      // number its own read returned.
      await expect(page.getByText(ARCHIVED_FIGURE)).toBeVisible();
      await expect(page.getByText(DUPLICATES_FIGURE)).toBeVisible();

      const archived = page.getByRole("link", { name: /View archived records/ });

      await expect(archived).toBeVisible();
      await expect(archived).toContainText(/\d/);

      const duplicates = page.getByRole("link", { name: /Review these pairs/ });

      await expect(duplicates).toBeVisible();
      await expect(duplicates).toContainText(/\d/);

      // The archived figure opens §50's list filtered to §47's withdrawn
      // records — the one deliberate lifecycle filter the list supports, and
      // what a browser adds is that the filter survives the round trip.
      await archived.click();
      await page.waitForURL(/\/residents\?/);
      expect(new URL(page.url()).searchParams.get("status")).toBe("ARCHIVED");

      // And the duplicates figure opens §44's queue rather than the registry:
      // a candidate is a pair, and the registry has no address for one.
      await page.goto(SURFACE);
      await page.getByRole("link", { name: /Review these pairs/ }).click();
      await page.waitForURL(/\/duplicates/);
      expect(new URL(page.url()).pathname).toBe("/duplicates");
    });
  });

  test("omits the duplicates widget where detection is not adopted", async ({
    browser,
  }) => {
    await onTheDashboard(
      browser,
      async (tenant) => {
        const page = await tenant.newPage();
        const response = await page.goto(SURFACE);

        /*
          §121's gating claim, in the only place the *rendered* page can settle
          it. The dashboard is still a dashboard — 200, with the two ungated
          figures on it — and the third card is absent rather than empty: no
          heading, so nothing greyed out and nothing telling a reader to ask an
          administrator (§33, §63).
        */
        expect(response?.status()).toBe(200);
        await expect(page.getByText(FIGURE)).toBeVisible();
        await expect(page.getByText(ARCHIVED_FIGURE)).toBeVisible();
        await expect(page.getByText(DUPLICATES_FIGURE)).toHaveCount(0);
        await expect(
          page.getByRole("link", { name: /Review these pairs/ }),
        ).toHaveCount(0);
      },
      [DUPLICATE_DETECTION_FLAG],
    );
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
