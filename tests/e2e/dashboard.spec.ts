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
import {
  registryRegistrar,
  removeRegistryFixture,
  seedRegistryFixture,
  type RegistryFixture,
} from "./fixtures/registry";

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
 * ## The register these figures are about is this file's own
 *
 * **`pnpm db:seed` creates no residents.** Every figure here was therefore zero
 * on a correctly set-up worktree, and the assertions below were either failing
 * outright — recharts draws no rectangle for a zero-height bar, so #118's bars
 * never appeared — or passing against nothing. The one that appeared to pass
 * was the worse of the two: a municipality with no senior citizens is a real
 * answer that §50's list states in words, so the age-group test took that
 * branch and proved only that an empty registry is empty.
 *
 * So `beforeAll` registers the population the tests assert on, through the API
 * and as the barangay actors a registration actually comes from, and `afterAll`
 * takes it back out. `./fixtures/registry.ts` is that fixture and argues its
 * own shape — two populated barangays and one deliberately empty, residents on
 * both sides of both of §40's boundaries, one record corrected and one archived
 * — and every assertion below that compares a figure to a list is written
 * against a figure that fixture guarantees is non-zero.
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so this file
 * skips there. To run it against the Clerk development instance:
 *
 * 1. A fixture user that is a `super_admin` (§21.1, Clerk public metadata
 *    `micsPlatformRole`) and an `org:municipal_admin` of both municipalities'
 *    organizations — the platform role to write the flags, and the organization
 *    role for `org:report:read` and `org:resident:read`, which the dashboard
 *    and the list it links to read with, and for the `org:user:update` and
 *    `org:resident:update`/`org:resident:archive` the fixture assigns, corrects
 *    and withdraws with.
 * 2. **The barangay account the runbook already describes** for
 *    `resident-registration.spec.ts`, named by `E2E_BARANGAY_CLERK_USER_EMAIL`
 *    and mirrored (§16.2) — no extra account. Barangay-scoped, because
 *    registering is a barangay's own act: the body has no field naming one, so
 *    a record's barangay is the actor's scope and a municipality-wide
 *    administrator is refused. The fixture posts that one account to each of
 *    two barangays in turn through §56.1's assignment, files a share in each,
 *    and puts it back where it found it — which is how §48's distribution gets
 *    more than a single bar without a second account and without leaving the
 *    instance changed.
 *
 *    That posting is **shared state while this hook runs**, which is one more
 *    reason not to run this file beside the other tenant specs: `fullyParallel`
 *    is on, `mode: "serial"` only orders the tests *within* a file, and every
 *    test here also switches the enabled municipality's capabilities off when
 *    it finishes. A whole-suite run that interleaves this file with
 *    `resident-registration.spec.ts` or `duplicate-dialog.spec.ts` can see
 *    either of those refused with `FEATURE_DISABLED` or filing into a barangay
 *    they did not choose. Run this file on its own, as
 *    `pnpm test:e2e tests/e2e/dashboard.spec.ts`.
 * 3. Both municipalities seeded (`pnpm db:seed`) and attached to those Clerk
 *    organizations — the seed leaves `clerk_org_id` null, and §20 refuses a
 *    tenant that has none. The enabled one needs **three active barangays**,
 *    which is what the seed creates: two to populate and one to leave empty.
 * 4. `E2E_CLERK_USER_EMAIL`, `E2E_ENABLED_TENANT_HOSTNAME` and
 *    `E2E_DISABLED_TENANT_HOSTNAME` in `.env` or `.env.local`, and the Clerk
 *    CLI authenticated on the machine (`clerk whoami`).
 * 5. A webhook relay running beside the run, as every authenticated spec needs:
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
 * One entry of §48's distribution, by the accessible name the card composes
 * from a barangay's name and its figure.
 *
 * The two together rather than the name alone, because the claim is about the
 * number *beside* that barangay — a name found next to somebody else's figure
 * would satisfy a looser locator. Anchored at both ends, so `Barangay 1 0` is
 * not also a match for a barangay whose figure is ten.
 *
 * `figureOn` cannot serve here: it reads the digits left after stripping the
 * label, and a barangay called "Barangay 1" carries one of its own.
 */
function entryName(barangay: string, figure: RegExp): RegExp {
  return new RegExp(`^${barangay.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ${figure.source}$`);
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

/**
 * The same two figures as links, by the accessible name each carries.
 *
 * **The number comes first.** A figure is one anchor around the count and the
 * words under it (`WidgetFigure`), so the name a reader's screen reader
 * announces is `11 Registered Aug 16 – Sep 14, 2026` — and a locator anchored
 * at the verb matches nothing. It matched nothing before this ticket too; the
 * test using it had simply never run, because the one above it failed first on
 * a registry nothing seeded.
 *
 * The window is left unmatched past the verb: which days it names is the
 * widget's arithmetic and is asserted from the `href` below, where it is two
 * parseable dates rather than a formatted range in a reader's locale.
 */
const REGISTERED_FIGURE = /^\d[\d,]* Registered /;
const UPDATED_FIGURE = /^\d[\d,]* Updated /;

/** The same names, narrowed to a figure that is not a zero. */
const NON_ZERO_FIGURE = /^[1-9]/;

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

/**
 * #119's three distribution cards, by the headings a reader sees — needed here
 * because #122 asserts the barangay dashboard carries *all nine* figures rather
 * than the headline ones.
 */
const AGE_GROUP_CHART = "Population by age group";
const SEX_CHART = "Population by sex";
const CIVIL_STATUS_CHART = "Population by civil status";

/**
 * #123's card — the one figure the barangay dashboard has and the
 * municipality's does not, and the mirror of the two it goes without.
 *
 * A purok is free text below the barangay (§39) and nothing makes it unique, so
 * a municipality-wide fold would be one bar over as many different places as
 * there are barangays. The endpoint refuses that caller and the page never
 * composes the card for them, which is why this appears in `BARANGAY_FIGURES`
 * below and is asserted absent above.
 */
const PUROK_CHART = "Population by purok";

/**
 * The headings §49's dashboard must carry, and the two it must not (#122, #123).
 *
 * Nine of them are §48's, read at a barangay's scope; the tenth is #123's
 * population by purok, which the municipality dashboard does not carry.
 *
 * Spelled here rather than imported, for `ARCHIVED_FIGURE`'s reason: the
 * constants beside each widget are the *page's* copy, and a test asserting on
 * them would pass a rename that changed what is on screen.
 */
const BARANGAY_FIGURES = [
  FIGURE,
  AGE_GROUPS_CARD,
  // #123's, which is this dashboard's alone.
  PUROK_CHART,
  AGE_GROUP_CHART,
  SEX_CHART,
  CIVIL_STATUS_CHART,
  NEW_REGISTRATIONS,
  RECENTLY_UPDATED,
  ARCHIVED_FIGURE,
  DUPLICATES_FIGURE,
];

/** The sentence under the heading, which names whose register this is. */
const BARANGAY_SUBTITLE = "Your barangay's register, in figures.";
const MUNICIPALITY_SUBTITLE = "Your municipality's register, in figures.";

/**
 * One of those headings, matched as a whole line rather than as a substring.
 *
 * `getByText` is a substring match by default, and "Archived records" is inside
 * two other things on this page: the link under the figure reads "View archived
 * records", and the total residents card explains itself as "Everyone on the
 * register, excluding merged and archived records". A loose match therefore
 * resolves to three elements and fails as a strict-mode violation — which is
 * how this read *did* fail, the first time the test using it was ever reached.
 *
 * Exact, and not scoped to `[data-slot="card-title"]`: what the assertion is
 * about is that a reader sees those words as a heading, and pinning the slot
 * would make it about the card component instead.
 */
function heading(page: Page, title: string): Locator {
  return page.getByText(title, { exact: true });
}

const config = clerkSessionConfig(process.env);
const registrar = registryRegistrar(process.env);

test.describe("the municipality dashboard", () => {
  test.skip(
    config === null || registrar === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL, " +
      "E2E_ENABLED_TENANT_HOSTNAME, E2E_DISABLED_TENANT_HOSTNAME and " +
      "E2E_BARANGAY_CLERK_USER_EMAIL " +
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
   * The register every figure below is about, established once for the file.
   *
   * Once rather than per test, and that is what `mode: "serial"` already buys:
   * six registrations, two sign-ins and an assignment apiece is a minute the
   * nine tests would otherwise each pay for a population none of them changes.
   * Nothing below writes a resident, so one fixture is enough for all of them.
   */
  let registry: RegistryFixture;

  test.beforeAll(async ({ browser }) => {
    /*
      Its own timeout, because `describe.configure` sets the *tests*' and a
      hook keeps Playwright's default thirty seconds. Three sign-ins, an
      assignment apiece and eight writes do not fit in that, and the failure
      when they do not is a hook timeout followed by a cascade of "target page
      has been closed" — which reads like a browser fault rather than a budget.
    */
    test.setTimeout(300_000);

    registry = await seedRegistryFixture(browser, session, registrar!);
  });

  /**
   * And out again, so a second consecutive run asserts on its own register
   * rather than on this one's as well. See `removeRegistryFixture` for why the
   * removal is the one thing here that goes below the API, and for what it
   * deliberately leaves behind.
   */
  test.afterAll(async () => {
    test.setTimeout(60_000);

    if (registry !== undefined) {
      await removeRegistryFixture(registry);
    }
  });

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
    /**
     * Who reads the page. The municipal administrator by default, because the
     * flags have to be written by a `super_admin` and reading as the same
     * account costs one sign-in rather than two.
     *
     * #122's test passes the barangay clerk instead — the *same* surface, read
     * by an account whose scope is one barangay. It is a parameter rather than
     * a second helper because the capability switching around it is identical:
     * a barangay dashboard is this municipality's dashboard, and there is no
     * second flag and no second page to roll out.
     */
    reader: string = session.actor,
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

      const tenant = await signedInAt(browser, session.enabledHostname, reader);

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

      /*
        And the number is at least the register this run built. `toContainText`
        on a digit is satisfied by a zero, which is what the whole page rendered
        before `beforeAll` existed — so the figure is compared against something
        rather than only shown to be a figure. "At least" and not "exactly",
        because the municipality may hold records this run did not write, and a
        spec that demanded the tenant be empty apart from its own fixture would
        fail on any database somebody had worked in.
      */
      expect(await figureOn(figure)).toBeGreaterThanOrEqual(registry.inCirculation);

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

        A partition of nothing satisfies that too, which is why it is no longer
        the only thing asserted. The fixture put residents on both sides of both
        of this municipality's boundaries, so all three groups have something in
        them and the sum below is a real partition of a real total rather than
        three blanks agreeing on zero — which is exactly what this assertion was
        checking before `beforeAll` existed.
      */
      expect(minors + adults + seniors).toBe(total);
      expect(minors).toBeGreaterThanOrEqual(registry.minors);
      expect(adults).toBeGreaterThanOrEqual(registry.adults);
      expect(seniors).toBeGreaterThanOrEqual(registry.seniors);
      expect(total).toBeGreaterThanOrEqual(registry.inCirculation);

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
        zero, so both readings are kept. The fixture guarantees the second one
        here — `registry.seniors` is not zero, and the assertion above says the
        page agreed — so it is the branch this run takes; the first stays for the
        tenant that legitimately has nobody, and reads the pagination line rather
        than the empty table.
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
        And not #123's, which is the barangay dashboard's alone: a purok name is
        unique only inside a barangay, so folding one across a municipality
        would be a false figure rather than a coarse one. Absent rather than
        empty — no card, no heading and no chart (§63; #123).
      */
      await expect(page.getByText(PUROK_CHART)).toHaveCount(0);

      /*
        The bars, which is the claim no other suite can make: recharts emits
        its geometry only after the container has been measured, so a rendered
        rectangle is the proof that the chart resolved rather than that the
        markup named one.
      */
      const bars = page.locator(".recharts-bar-rectangle");

      await expect(bars.first()).toBeVisible();

      /*
        More than one of them, which is the assertion the fixture's second
        barangay exists for. A chart with a single bar draws the same rectangle
        whether the distribution has one entry or the component dropped the
        rest, and a zero-population municipality draws none at all — which is
        how this test failed before `beforeAll` existed, at the line above.

        By the second rectangle's visibility rather than by `count()`: a count
        is one snapshot, and recharts measures its container and then paints, so
        an assertion taken between the first bar and the second would fail on
        the animation rather than on the distribution.
      */
      await expect(bars.nth(1)).toBeVisible();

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

      /*
        And #118's own criterion, which is about the barangay that is *not* on
        the chart: a unit that has registered nobody is still listed, at zero.
        The fixture left one active barangay empty precisely so this has
        something to be about — it is the entry a consolidator opens the card
        looking for, and a component that filtered its zeroes back out would
        pass every other assertion here.

        By the link's accessible name, which the card composes from the
        barangay's name and its figure, so the two are asserted together rather
        than a name being found beside somebody else's number.
      */
      await expect(card.getByRole("link", { name: entryName(registry.empty.name, /0/) }))
        .toBeVisible();

      // The populated two are on it as well, each at a figure that is not a
      // zero — so the entries are distinguishable rather than a roster of
      // identical blanks, and the chart's two bars are these two rows.
      for (const barangay of registry.populated) {
        await expect(
          card.getByRole("link", { name: entryName(barangay.name, /[1-9][\d,]*/) }),
        ).toBeVisible();
      }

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
        [NEW_REGISTRATIONS, REGISTERED_FIGURE, "registeredFrom"],
        [RECENTLY_UPDATED, UPDATED_FIGURE, "updatedFrom"],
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

        /*
          And a figure rather than a zero. The fixture registered its whole
          population minutes ago and corrected one of the records, so both
          windows have something in them — and the two deliberately overlap,
          because a record registered and then corrected inside the window is
          counted by each (§48). A zero here would satisfy every other assertion
          in this loop, which is what it did on a registry nothing seeded.
        */
        await expect(figure).toHaveAccessibleName(NON_ZERO_FIGURE);

        // And the link carries that same window into §50's list, so the number
        // and the records behind it describe one span. The equality of the two
        // totals is `tests/integration/dashboard-metrics.test.ts`'s claim; what
        // a browser adds is that the address survives a real navigation.
        const href = await figure.getAttribute("href");

        expect(new URL(href!, page.url()).searchParams.get(parameter)).toMatch(
          /^\d{4}-\d{2}-\d{2}$/,
        );
      }

      await page.getByRole("link", { name: REGISTERED_FIGURE }).click();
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
      await expect(page.getByRole("link", { name: UPDATED_FIGURE })).toBeVisible();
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
      await expect(heading(page, ARCHIVED_FIGURE)).toBeVisible();
      await expect(heading(page, DUPLICATES_FIGURE)).toBeVisible();

      const archived = page.getByRole("link", { name: /View archived records/ });

      await expect(archived).toBeVisible();
      await expect(archived).toContainText(/\d/);

      /*
        And not a zero: the fixture withdrew one of the records it registered
        (§47), so this figure has something to count and the list its link opens
        below is not the empty one. A zero here is what every worktree showed
        before — the figure rendered, the assertion above passed, and nothing
        about §47's exclusion had been exercised at all.
      */
      expect(await figureOn(archived)).toBeGreaterThanOrEqual(registry.archived);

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
        await expect(heading(page, ARCHIVED_FIGURE)).toBeVisible();
        await expect(heading(page, DUPLICATES_FIGURE)).toHaveCount(0);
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

  test("is §49's dashboard for a barangay employee, and carries no selector", async ({
    browser,
  }) => {
    await onTheDashboard(
      browser,
      async (tenant) => {
        const page = await tenant.newPage();
        const response = await page.goto(SURFACE);

        // The same address, and not a second page: there is one dashboard,
        // composed at the scope the reader's own context carries (#122).
        expect(response?.status()).toBe(200);

        // Whose register it is, in the reader's own words — and not the
        // municipality's, which is the sentence this account must never be
        // shown.
        await expect(page.getByText(BARANGAY_SUBTITLE)).toBeVisible();
        await expect(page.getByText(MUNICIPALITY_SUBTITLE)).toHaveCount(0);

        // Every figure with a barangay counterpart, by the headings a reader
        // sees, plus #123's own. Not the headline ones: the acceptance
        // criterion is that a barangay employee gets the whole dashboard.
        for (const figure of BARANGAY_FIGURES) {
          await expect(heading(page, figure), figure).toBeVisible();
        }

        /*
          And neither figure that is *about* the barangays. Absent rather than
          empty: no card, no heading and no chart — and no bar either, which is
          the rendering a reader would otherwise see repeating the total above
          it (§63; `src/app/dashboard/page.tsx`).
        */
        await expect(page.getByText(DISTRIBUTION)).toHaveCount(0);
        await expect(page.getByText(COVERAGE)).toHaveCount(0);

        /*
          **No barangay selector, because there is nothing to select.** Asserted
          as the absence of any control at all rather than of a named one: the
          scope comes from the resolved request context, so a `<select>`, a
          combobox or a form on this page would be asking a reader to choose
          something no predicate reads — and asking it in the one place §14 says
          a scope may never come from. The three charts that *are* here draw
          SVG and no controls.
        */
        await expect(page.locator("select")).toHaveCount(0);
        await expect(page.getByRole("combobox")).toHaveCount(0);
        await expect(page.locator("form")).toHaveCount(0);

        /*
          #123's card, drawn rather than only headed. A `ResponsiveContainer`
          measures the DOM before recharts emits any geometry, so a rendered
          rectangle inside this card is the proof that the aggregate resolved
          and the chart painted — which a heading assertion cannot make, and
          which is the claim no other suite can make at all. The fixture gives
          both of its barangays a purok for exactly this
          (`tests/e2e/fixtures/registry.ts`).

          Scoped to the card: three other charts are on this page, so an
          unscoped `.recharts-bar-rectangle` would be satisfied by any of them.
        */
        const purokCard = page
          .locator('[data-slot="card"]')
          .filter({ hasText: PUROK_CHART });

        await expect(
          purokCard.locator(".recharts-bar-rectangle").first(),
        ).toBeVisible();

        /*
          And **nothing on it is a link** — ticket 123's headline decision,
          stated where a person would notice it failing. §50's list has no purok
          filter and this phase adds none, so an anchor here would either
          fabricate a filter language for one widget or open a list that ignores
          the thing clicked. Every other distribution on this page renders one
          anchor per entry, which is exactly why this is worth asserting: the
          way to break it is to copy the card beside it.

          Instance-independent, unlike a claim about which puroks are on the
          chart: whichever barangay this instance's clerk is posted to, and
          whatever its register holds, the card carries no anchor.
        */
        await expect(purokCard.getByRole("link")).toHaveCount(0);

        /*
          The figure opens the records it counted, already narrowed. The address
          is the municipality dashboard's own and names no barangay — what
          narrows it is §50's repository, under the same scope the aggregate was
          computed under — so the list's total being this figure is the whole of
          #122's "every figure links where its counterpart links" claim, stated
          where a person would notice it failing.

          Both readings kept, as the age-group test keeps them: a barangay whose
          register is empty is a real answer that §50's list states in words.
          Which branch this run takes depends on where the instance's barangay
          clerk is posted, and the spec must not weaken to assume.
        */
        const figure = page.getByRole("link", { name: TOTAL_FIGURE });

        await expect(figure).toBeVisible();

        const counted = await figureOn(figure);

        await figure.click();
        await page.waitForURL(/\/residents\?/);
        expect(new URL(page.url()).pathname).toBe("/residents");
        // The address carries no barangay: a link says *which* residents and
        // never *whose* (`src/app/dashboard/metric-links.ts`).
        expect(new URL(page.url()).searchParams.get("barangayId")).toBeNull();

        if (counted === 0) {
          await expect(
            page.getByRole("status").filter({ hasText: /^No residents$/ }),
          ).toBeVisible();
        } else {
          await expect(
            page.getByText(new RegExp(`of ${counted} residents?\\b`)),
          ).toBeVisible();
        }
      },
      [],
      // The barangay account the registry fixture already needs, read here
      // rather than written to: nothing below assigns it or moves it.
      registrar!,
    );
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
