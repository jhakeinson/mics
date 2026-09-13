import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";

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
 * Tickets #116, #117, #118 and #120 in a browser (PRD §33, §40, §48, §50, §52,
 * §63, §85; ADR-0025): the municipality dashboard renders its figures, each
 * opens the records it counted, §48's distribution actually draws, and a widget
 * that fails shows its error while the rest of the page — including every
 * sibling figure — renders.
 *
 * The claims here are ones only a browser can make. The bars in particular
 * exist nowhere else: a `ResponsiveContainer` measures the DOM before recharts
 * emits any geometry, so every test outside a browser sees the chart as an
 * empty wrapper (`tests/unit/chart-primitive.test.tsx` says so, and
 * `tests/unit/dashboard-barangay-widgets.test.tsx` asserts the palette it
 * declares instead). The route handler's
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

const CAPABILITIES = [CAPABILITY, RESIDENT_REGISTRY_FLAG, DUPLICATE_DETECTION_FLAG];

/** The gated surface, and what it must show once the capability is on. */

/** The gated surface, and what it must show once the capability is on. */
const SURFACE = "/dashboard";
const FIGURE = "Total residents";

/** ticket 118's two widgets, by the heading each card carries. */
const COVERAGE = "Active barangays";
const DISTRIBUTION = "Population by barangay";

/**
 * §48's age-group card, and the one figure on it this file follows (#117).
 *
 * The senior citizens rather than all three: what a browser adds is that a
 * *figure* is a link a person can follow onto §52's filter and that the list
 * agrees with the number they clicked. That the other two behave the same way
 * is the unit suite's claim about one mapping
 * (`tests/unit/dashboard-metric-links.test.ts`), and re-walking it here would
 * cost two more page loads to prove the same thing three times.
 */
const AGE_GROUPS_CARD = "Age groups";
const MINOR_FIGURE = /Minors/;
const ADULT_FIGURE = /Adults/;
const SENIOR_FIGURE = /Senior citizens/;
const TOTAL_FIGURE = /View these residents/;

/**
 * The "Age groups" card, as the only place its three figures are looked for.
 *
 * Since #119 the same three labels and numbers appear a second time, in the
 * age-group *chart*'s list of links — which is deliberate rather than a
 * duplicate to remove: §48 asks for the counts and §49 asks for the chart, and
 * that list is the chart's accessible equivalent. So an unscoped
 * `getByRole("link", { name: /Senior citizens/ })` resolves to two elements and
 * fails Playwright's strict mode; the locators below are scoped to one card,
 * and *which* card a figure is on is now part of what they assert.
 *
 * Scoped by an exact match on the card's own title element, and not by
 * `filter({ hasText })`: that matches a case-insensitive substring anywhere in
 * the card, and the chart card's description names this one — so a text filter
 * would select both cards and fail in exactly the way it is here to prevent.
 */
function ageGroupsCard(page: Page): Locator {
  return page
    .locator('[data-slot="card"]')
    .filter({ has: page.locator('[data-slot="card-title"]', { hasText: /^Age groups$/ }) });
}

/**
 * The number a figure shows, as a reader sees it.
 *
 * The labels carry no digits of their own, so what is left after stripping
 * everything but them is the figure — including the thousands separators `Intl`
 * put there and which §50's list writes without (`ResidentPagination`).
 */
async function figureOn(link: Locator): Promise<number> {
  await expect(link).toBeVisible();

  return Number((await link.innerText()).replace(/\D/g, ""));
}

/**
 * The probe that makes one widget throw — §48's counterpart to
 * `/diagnostics?fail=render`, and the only way to observe the error boundary
 * from outside the process. See `TotalResidentsWidget`.
 */
const FAILING_WIDGET = `${SURFACE}?fail=total-residents`;

/** §48's two activity figures (#120), by the headings a reader sees. */
const NEW_REGISTRATIONS = "New registrations";
const RECENTLY_UPDATED = "Recently updated";

/** The same probe aimed at one of #120's widgets, so a *sibling* figure is the
 * thing observed to survive it. */
const FAILING_ACTIVITY_WIDGET = `${SURFACE}?fail=new-registrations`;

/**
 * #121's two figures, by the headings a reader sees: one ungated and one behind
 * `duplicate_detection`. Spelled here rather than imported, deliberately — the
 * constants are the *page's* copy, and a test asserting on them would pass a
 * rename that changed what is on screen.
 */
const ARCHIVED_FIGURE = "Archived records";
const DUPLICATES_FIGURE = "Potential duplicates";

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
    /** Capabilities to leave *off* for this run - #121's gating test uses it. */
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

  test("opens §52's filter from an age-group figure, at the count it showed", async ({
    browser,
  }) => {
    await onTheDashboard(browser, async (tenant) => {
      const page = await tenant.newPage();

      await page.goto(SURFACE);

      // The card itself, not `getByText(AGE_GROUPS_CARD)`: since #119 the
      // chart card's description names this one too, so a bare text locator
      // matches two elements and fails strict mode.
      await expect(ageGroupsCard(page)).toBeVisible();

      const card = ageGroupsCard(page);
      const senior = card.getByRole("link", { name: SENIOR_FIGURE });
      const [minors, adults, seniors, total] = await Promise.all([
        ...[MINOR_FIGURE, ADULT_FIGURE, SENIOR_FIGURE].map((name) =>
          figureOn(card.getByRole("link", { name })),
        ),
        // The total is the headline card's own figure and is not repeated by
        // any chart, so it stays a page-wide locator.
        figureOn(page.getByRole("link", { name: TOTAL_FIGURE })),
      ]);

      /*
        §48's sum, observed on the page rather than in a payload: the three
        groups partition the row set the total counted, so they add up to it
        exactly — `date_of_birth` is not nullable and a residual group would be
        a bug.

        It is also what keeps the assertion below from resting on a zero. A
        tenant whose registry holds no senior citizens is a legitimate answer
        and the list says so in words, so "the list agreed with a zero" is
        checked but proves little on its own; the sum is what says this card
        rendered a real partition of a real total rather than three blanks.

        Not asserted to be non-zero, deliberately: an empty registry is a
        configuration of the fixture tenant rather than a fault in the page, and
        a spec that failed on one would be reporting the runbook's job as this
        code's (`docs/runbooks/e2e.md`).
      */
      expect(minors + adults + seniors).toBe(total);

      const counted = seniors;

      await senior.click();

      // §52's own vocabulary in the address, and not a `?metric=` of the
      // dashboard's own invention: the list parses `ageGroup` and nothing here
      // taught it a second language (`src/app/dashboard/metric-links.ts`).
      await page.waitForURL(/ageGroup=SENIOR/);
      expect(new URL(page.url()).pathname).toBe("/residents");

      /*
        And the list's total is the figure that opened it. Both are one range of
        dates of birth over one lifecycle fragment, resolved against this
        municipality's thresholds — the acceptance criterion, stated where a
        person would notice it failing.

        An empty group is a real answer on a municipality whose registry holds
        no senior citizens, and the list says so in words rather than with a
        zero, so both readings are accepted.
      */
      if (counted === 0) {
        /*
          The pagination line, by its exact words and its `status` role rather
          than by a substring: §50's empty *table* also begins "No residents
          match these filters", so a loose match here resolves to two elements
          and fails on precisely the municipality this branch exists for.
        */
        await expect(
          page.getByRole("status").filter({ hasText: /^No residents$/ }),
        ).toBeVisible();
      } else {
        await expect(
          page.getByText(new RegExp(`of ${counted} residents?\\b`)),
        ).toBeVisible();
      }
    });
  });

  test("draws the distribution, and an entry opens that barangay's residents", async ({
    browser,
  }) => {
    await onTheDashboard(browser, async (tenant) => {
      const page = await tenant.newPage();

      await page.goto(SURFACE);

      await expect(page.getByText(COVERAGE)).toBeVisible();
      await expect(page.getByText(DISTRIBUTION)).toBeVisible();

      /*
        The bars, which is the claim no other suite can make: recharts emits
        its geometry only after the container has been measured, so a rendered
        rectangle is the proof that the chart resolved rather than that the
        markup named one.
      */
      const bars = page.locator(".recharts-bar-rectangle");

      await expect(bars.first()).toBeVisible();

      /*
        ADR-0025 in a browser. The bar's `fill` is `var(--color-total)`, which
        `ChartStyle` declared as `var(--chart-1)` from the builder's config — so
        a resolved, non-empty computed fill is the whole chain holding: token
        declared in the stylesheet, custom property written by the primitive,
        and the mark painted from it. A municipality's branding is deliberately
        not in that chain; `--chart-*` is absent from `DESIGN_TOKEN_NAMES`.
      */
      const painted = await bars.first().evaluate((node) => {
        const computed = getComputedStyle(node);

        return {
          fill: computed.fill,
          token: computed.getPropertyValue("--chart-1").trim(),
        };
      });

      expect(painted.token).not.toBe("");
      expect(painted.fill).not.toBe("none");
      expect(painted.fill).not.toBe("");

      /*
        And an entry is a link a person can follow to the list filtered to that
        barangay — the list on the card beside the chart, because an anchor
        inside the SVG would not exist in the document the server sent
        (`src/app/dashboard/barangay-population.tsx`).

        The barangay is read off the rendered card rather than named here: which
        barangays this instance's municipality has is the seed's business, and a
        spec that hard-coded one would fail on a tenant that renamed it.
      */
      const card = page
        .locator('[data-slot="card"]')
        .filter({ hasText: DISTRIBUTION });
      const entry = card.getByRole("link").first();

      await expect(entry).toBeVisible();

      const href = await entry.getAttribute("href");

      // Written in §52's own vocabulary, and no other: the figure and the page
      // it opens are one filter language (`src/modules/residents/list-contract.ts`).
      expect(new URL(href!, page.url()).searchParams.get("barangayId")).toBeTruthy();

      await entry.click();
      await page.waitForURL(/\/residents\?/);
      expect(new URL(page.url()).pathname).toBe("/residents");
      expect(new URL(page.url()).searchParams.get("barangayId")).toBeTruthy();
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
      // with the same heading, so the grid did not collapse around it — with
      // ticket 118's two widgets beside it, each having resolved on its own.
      await expect(page.getByText(FIGURE)).toBeVisible();
      await expect(page.getByText(COVERAGE)).toBeVisible();
      await expect(page.getByText(DISTRIBUTION)).toBeVisible();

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

      // …and containment is about the *siblings*, not only about the header:
      // the age-group card beside it resolved its own read and rendered its own
      // figures, which is what "one endpoint, one aggregate, one card" bought
      // (#117).
      await expect(
        ageGroupsCard(page).getByRole("link", { name: SENIOR_FIGURE }),
      ).toBeVisible();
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
      await expect(page.getByText(AGE_GROUPS_CARD)).toHaveCount(0);
    } finally {
      await tenant.close();
    }
  });
});
