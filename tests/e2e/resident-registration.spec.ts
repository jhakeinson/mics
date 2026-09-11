import type { Browser, BrowserContext, Page } from "@playwright/test";

import { RESIDENT_REGISTRY_FLAG } from "../../src/modules/residents/capability";

import { expect, test } from "./fixtures/tenant";
import { platformHostname, tenantBaseUrl, withPlatformPort } from "./fixtures/base-url";
import {
  clerkSessionConfig,
  platformReadUrl,
  signIn,
  writeMunicipalityFlag,
} from "./fixtures/clerk-session";

/**
 * Tickets #73, #77, #78 and #79 in a browser (PRD §38, §39, §45, §43, §50,
 * §51, §52): a barangay employee opens the registration form, saves, lands on
 * that resident's own page — with the code the system allocated on it, and
 * #75's derived age group beside the date of birth that produced it (§40) —
 * then finds the same person by searching the registry for their surname
 * (§51), shares that address, clears the search back to the order it was
 * carrying, narrows the registry with §52's filters, shares *that* address and
 * has it come back identically, and hides a column that stays hidden for them
 * and for nobody else.
 *
 * The claim this run makes that no other suite can. The integration suite
 * proves the route writes the row, allocates the code, orders and pages the
 * registry and refuses everybody else; the unit suite proves each page renders
 * what it is handed. What only a browser shows is the loop closing: a form
 * posted over HTTP, a `201` carrying an id nobody typed, a client-side
 * navigation to a page that did not exist a moment ago, a server render of the
 * record that was actually written — and that same record turning up in a list
 * the clerk did not write, found by typing a name into a box and reached by an
 * address they can share.
 *
 * The list, search and filter halves are deliberately in this journey rather
 * than in specs of their own: "and then finds it by searching" is only a claim
 * if the resident it finds is the one this run registered, and "these filters
 * match them and those do not" is only a claim about a resident whose sex,
 * date of birth and barangay this run chose. A second spec would have to
 * register one to have anything to narrow, and would be this journey with a
 * second registration in it.
 *
 * #79's two claims that need *no* resident — that a barangay actor is offered
 * no barangay selector and a municipality-wide one is — are a test of their
 * own below, because they are about two different accounts rather than about a
 * record.
 *
 * It leaves a resident behind in whatever database the run points at, which is
 * the Neon **dev** branch (`playwright.config.ts` reads `.env`). That is
 * accepted rather than cleaned up: §47 makes a resident soft-deleted and never
 * removed, so a "tidy up" step would be the suite exercising an archive
 * operation this phase does not have. Every record the run creates carries the
 * surname `Playwright-<timestamp>`, so they are findable and distinguishable
 * from a municipality's real data.
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so this file
 * skips there. To run it against the Clerk development instance:
 *
 * 1. The ordinary fixture user of `E2E_CLERK_USER_EMAIL`: a `super_admin`
 *    (§21.1, Clerk public metadata `micsPlatformRole`), which is what switches
 *    the capability on for the tenant through §36's administration API. The
 *    flag defaults off for every municipality (CODING_STANDARDS 5.2), so
 *    without this there is no page to reach.
 * 2. **A second user**, named by `E2E_BARANGAY_CLERK_USER_EMAIL`: an
 *    `org:barangay_employee` of `E2E_ENABLED_TENANT_HOSTNAME`'s municipality
 *    (§21.2), whose mirror row carries a `barangay_id` (§22.1, §56.1). It has
 *    to be a second account, and not the fixture administrator: registration
 *    requires a scope naming one barangay, and a `municipal_admin`'s scope is
 *    the whole municipality, so they are refused by design (§22.1).
 * 3. That municipality seeded (`pnpm db:seed`), attached to its Clerk
 *    organization — the seed leaves `clerk_org_id` null and §20 refuses a
 *    tenant that has none — and holding at least one `ACTIVE` barangay for the
 *    employee to be assigned to.
 * 4. The employee's membership **mirrored, with the barangay set** (§16.2): a
 *    tenant request whose actor has no `users` row is refused as
 *    `NOT_MIRRORED`, and one whose row has no `barangay_id` resolves to no
 *    scope at all, which denies rather than widens (CODING_STANDARDS 1.4). The
 *    membership webhook writes the row; the barangay is assigned through §56.1's
 *    screen or by setting `users.barangay_id` directly.
 *
 * `docs/runbooks/e2e.md` is how to satisfy that list against the instance in
 * front of you — finding or creating each user with the `clerk` CLI rather
 * than reusing an id that may have gone stale, and why the webhook relay runs
 * beside every run.
 */

/**
 * The capability, imported rather than spelled again: the constant exists so
 * the key has one declaration, and a copy here would drift the day §88 renames
 * it. Imported from `./capability` and not the module barrel, which would pull
 * the database client into the harness.
 */
const CAPABILITY = RESIDENT_REGISTRY_FLAG;

const FORM = "/residents/new";
const REGISTRY = "/residents";

/**
 * The employee the journey drives as.
 *
 * A variable of its own rather than a second role on the existing fixture
 * account, because the two roles are mutually exclusive here in exactly the
 * way §22.1 intends: a Clerk user holds one role per organization, and the
 * administrator's is municipality-wide.
 */
function barangayEmployee(env: NodeJS.ProcessEnv): string | null {
  return env.E2E_BARANGAY_CLERK_USER_EMAIL || null;
}

const config = clerkSessionConfig(process.env);
const employee = barangayEmployee(process.env);

/**
 * A surname nobody in a municipality has, carrying the moment the run made it.
 *
 * Per run rather than per test, and unique rather than fixed: the dev branch
 * accumulates these, and a fixed name would make "did this run write a row"
 * unanswerable after the second run.
 */
const SURNAME = `Playwright-${Date.now()}`;

test.describe("registering a resident", () => {
  test.skip(
    config === null || employee === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL, " +
      "E2E_ENABLED_TENANT_HOSTNAME, E2E_DISABLED_TENANT_HOSTNAME and " +
      "E2E_BARANGAY_CLERK_USER_EMAIL (see the header of this file). The " +
      "nightly workflow holds no credential.",
  );

  /**
   * Two sign-ins, an administration write and a form submission is more than
   * Playwright's default 30 seconds allows for — each impersonation ticket is
   * a round trip to Clerk and back through ClerkJS.
   */
  test.describe.configure({ timeout: 180_000 });

  /** Narrowed for the tests below; `test.skip` above is what makes them safe. */
  const session = config!;
  const employeeActor = employee!;

  /** A signed-in browser on one tenant's origin. Closed by the caller. */
  async function signedInAt(
    browser: Browser,
    hostname: string,
    actor: string,
  ): Promise<BrowserContext> {
    const context = await browser.newContext({
      baseURL: tenantBaseUrl(withPlatformPort(hostname, process.env)),
    });
    const page = await context.newPage();

    await signIn(page, actor);
    await page.close();

    return context;
  }

  /** The platform's own hostname, which already carries the run's port (§8.1). */
  async function signedInAtPlatform(browser: Browser): Promise<BrowserContext> {
    const context = await browser.newContext({
      baseURL: tenantBaseUrl(platformHostname(process.env)),
    });
    const page = await context.newPage();

    await signIn(page, session.actor);
    await page.close();

    return context;
  }

  /**
   * The tenant's id, read through the platform's own API rather than out of
   * the database — the same reason `feature-flag-gating.spec.ts` gives: the
   * administration surface is what governs the rollout, and reaching into a
   * table for the id it governs would be a different test.
   */
  async function enabledMunicipalityId(platform: BrowserContext): Promise<string> {
    const response = await platform.request.get(platformReadUrl("/api/municipalities"));

    expect(
      response.ok(),
      `the platform register refused the super administrator: ${response.status()}`,
    ).toBe(true);

    const { data } = (await response.json()) as {
      data: { domains: { municipalityId: string; hostname: string }[] };
    };
    const domain = data.domains.find(
      (entry) => entry.hostname === session.enabledHostname,
    );

    expect(domain, `no municipality serves ${session.enabledHostname}`).toBeTruthy();

    return domain!.municipalityId;
  }

  /**
   * Picks a value out of one of the form's two selects.
   *
   * The controls are Radix's, so the options are not in the DOM until the
   * trigger is opened — which is also what a clerk does, and why this is
   * driven rather than set.
   */
  async function choose(page: Page, field: string, option: string): Promise<void> {
    await page.locator(`#resident-${field}`).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  }

  /**
   * Finds one surname in the registry by typing it into §51's box — which is
   * what #78 made possible, and what this helper used to be a paginated walk
   * for.
   *
   * The walk is gone rather than kept beside this, and that is the point of
   * the ticket: the dev branch accumulates residents and the registry's
   * resting order is alphabetical (§50) rather than by registration, so
   * finding the row this run wrote meant following up to twenty-five pages of
   * somebody else's. One request now, and the surname carries the run's
   * timestamp so it matches exactly one resident.
   *
   * It leaves the browser on the searched address, which the caller goes on to
   * share, reload and clear — the round trip §78 owns.
   */
  async function findInRegistry(page: Page, surname: string): Promise<boolean> {
    await page.goto(`${REGISTRY}?sort=name&direction=asc&limit=100`);

    await expect(
      page.getByRole("heading", { name: "Residents", level: 1 }),
    ).toBeVisible();

    await page.getByLabel("Search the registry").fill(surname);
    await page.getByRole("button", { name: "Search", exact: true }).click();

    // The term lands in the address, which is the whole mechanism: a `GET`
    // form, a server answer, a URL a colleague can be sent (§50.1,
    // CODING_STANDARDS 6.5).
    await page.waitForURL(/[?&]q=/);

    return (await page.getByText(surname).count()) > 0;
  }

  test("fills the form, saves, and searches the registry for the resident", async ({
    browser,
  }) => {
    const platform = await signedInAtPlatform(browser);

    try {
      // Switched on deliberately rather than assumed: the flag defaults off
      // for every municipality, so "on" has to be a state this run
      // established (CODING_STANDARDS 5.2, §36).
      await writeMunicipalityFlag(platform, {
        key: CAPABILITY,
        municipalityId: await enabledMunicipalityId(platform),
        environment: session.environment,
        enabled: true,
      });
    } finally {
      await platform.close();
    }

    const tenant = await signedInAt(browser, session.enabledHostname, employeeActor);

    try {
      const page = await tenant.newPage();
      const response = await page.goto(FORM);

      expect(response?.status()).toBe(200);
      await expect(
        page.getByRole("heading", { name: "Register a resident", level: 1 }),
      ).toBeVisible();

      // The form offers no barangay and no municipality, because the contract
      // has no field for either (§14, §22.1). Not a disabled control — none
      // at all.
      await expect(page.locator("#resident-barangayId")).toHaveCount(0);
      await expect(page.locator("#resident-municipalityId")).toHaveCount(0);

      await page.locator("#resident-firstName").fill("Juana");
      await page.locator("#resident-lastName").fill(SURNAME);
      await page.locator("#resident-dateOfBirth").fill("1990-01-15");
      await choose(page, "sex", "Female");
      await choose(page, "civilStatus", "Single");

      await page.getByRole("button", { name: "Register resident" }).click();

      // The id is the system's: nothing the browser typed appears in it, and
      // it is a UUID rather than anything enumerable (ADR-0003).
      await page.waitForURL(
        /\/residents\/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        { timeout: 30_000 },
      );

      // The resident's own page, server-rendered from the record that was
      // written: their name, the barangay the record was filed in without
      // anyone choosing it, and §43's readable code.
      await expect(
        page.getByRole("heading", { name: `Juana ${SURNAME}`, level: 1 }),
      ).toBeVisible();
      await expect(page.getByText(/RES-\d{6}/)).toBeVisible();
      // The `Barangay` term of the address list, exactly: the value beside it
      // and the line in the header both contain the word, and the term is the
      // one thing on the page that is the *label* rather than the instance's
      // own data.
      await expect(page.getByText("Barangay", { exact: true })).toBeVisible();

      // §40's reading, which nobody typed and nothing stored: the date of
      // birth went in, and the age group came back off the municipality's own
      // thresholds (#75, ADR-0020). Asserted on the group rather than on the
      // number, so the case does not expire on a birthday.
      await expect(page.getByText("Age group", { exact: true })).toBeVisible();
      await expect(page.getByText("Adult", { exact: true })).toBeVisible();

      // And a reload of the same address is the same record: the page is the
      // server's answer to the URL rather than state left over from the form.
      const reloaded = await page.reload();

      expect(reloaded?.status()).toBe(200);
      await expect(page.getByText(/RES-\d{6}/)).toBeVisible();

      // #77 and #78: the same person, found by typing their surname into
      // §51's one box. The rows are the server's answer to an address —
      // nothing in the browser holds a list to filter — and the one this run
      // wrote is what came back.
      expect(
        await findInRegistry(page, SURNAME),
        `${SURNAME} was registered but is not in the registry`,
      ).toBe(true);

      // §50's columns, on the row that was just written: the barangay it was
      // filed in without anyone choosing it, and §40's classification, which
      // is derived as the page is read and stored nowhere (ADR-0020).
      const registryRow = page.getByRole("row").filter({ hasText: SURNAME });

      await expect(registryRow).toHaveCount(1);
      await expect(registryRow).toContainText("1990-01-15");
      await expect(registryRow).toContainText("Adult");
      await expect(registryRow).toContainText(/RES-\d{6}/);

      // #78: the term and the sort are both in the address, and the sort is
      // still there although it is not what ordered these rows — which is
      // what lets clearing the search land back on it (§51).
      const searched = new URL(page.url());

      expect(searched.searchParams.get("q")).toBe(SURNAME);
      expect(searched.searchParams.get("sort")).toBe("name");

      // While a term is present the order is relevance, so the column
      // headings go quiet: still headings, in the same place, no longer
      // offering an order the query would ignore.
      await expect(page.getByText("Date of birth", { exact: true })).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Sort by date of birth" }),
      ).toHaveCount(0);

      // The search is shareable: the address the searcher is looking at,
      // fetched again, is the same rows (§50.1).
      const revisited = await page.goto(searched.toString());

      expect(revisited?.status()).toBe(200);
      await expect(page.getByRole("row").filter({ hasText: SURNAME })).toHaveCount(1);

      // Clearing the term gives back the whole registry *in the sort the
      // address was carrying* — not the registry's default, and not a page of
      // nothing.
      await page.getByRole("link", { name: "Clear", exact: true }).click();
      await page.waitForURL((url) => !url.searchParams.has("q"));
      expect(new URL(page.url()).searchParams.get("sort")).toBe("name");

      // And the sort is a link again rather than client state: clicking a
      // column header changes the address, which is what a colleague would be
      // sent.
      await page.getByRole("link", { name: "Sort by date of birth" }).click();
      await page.waitForURL(/sort=dateOfBirth/);
      expect(new URL(page.url()).searchParams.get("direction")).toBe("asc");

      /*
        #79, first claim: **a filtered, sorted, paged URL reloads
        identically.**

        Built as an address rather than driven through the controls, which is
        the point of the criterion: this is the URL a colleague is sent, and
        what has to come back is the rows the sender saw. The filters are the
        ones this run's own resident satisfies — female, an adult by §40's
        reckoning of a 1990 birth, and a record in circulation — so "the right
        rows came back" is a claim about a resident whose values this run
        chose, with no search term in it (#78 owns that round trip).
      */
      const filtered =
        `${REGISTRY}?sex=FEMALE&ageGroup=ADULT&status=ACTIVE` +
        "&sort=dateOfBirth&direction=desc&limit=5&offset=0";

      expect((await page.goto(filtered))?.status()).toBe(200);
      await expect(
        page.getByRole("heading", { name: "Residents", level: 1 }),
      ).toBeVisible();

      // The rows the address produced, by §43's code — the identity a second
      // load has to reproduce. A count would agree under any filter of similar
      // selectivity; the codes name who.
      const codesOnFilteredPage = async (): Promise<string[]> =>
        page.locator("tbody tr td:first-child span").allInnerTexts();

      const firstLoad = await codesOnFilteredPage();

      // The filters reached the query rather than being decoration: this
      // registry has minors and senior citizens in it from earlier runs, and
      // an adults-only page does not show their classification.
      await expect(page.getByRole("cell", { name: "Minor", exact: true })).toHaveCount(0);
      await expect(
        page.getByRole("cell", { name: "Senior citizen", exact: true }),
      ).toHaveCount(0);
      // Nor the other sex, nor an archived record.
      await expect(page.getByRole("cell", { name: "Male", exact: true })).toHaveCount(0);
      await expect(page.getByRole("cell", { name: "Archived" })).toHaveCount(0);
      expect(firstLoad.length).toBeGreaterThan(0);
      expect(firstLoad.length).toBeLessThanOrEqual(5);

      // Reloaded: the same rows, in the same order, because the page is the
      // server's answer to the address and holds no state of its own.
      expect((await page.reload())?.status()).toBe(200);
      expect(await codesOnFilteredPage()).toEqual(firstLoad);

      // And fetched afresh as a colleague would, by navigating away and back:
      // still the same address, still the same rows.
      await page.goto(REGISTRY);
      expect((await page.goto(filtered))?.status()).toBe(200);
      expect(await codesOnFilteredPage()).toEqual(firstLoad);
      // Every parameter still in the address, which is what made it shareable.
      const shared = new URL(page.url()).searchParams;

      expect(shared.get("sex")).toBe("FEMALE");
      expect(shared.get("ageGroup")).toBe("ADULT");
      expect(shared.get("status")).toBe("ACTIVE");
      expect(shared.get("sort")).toBe("dateOfBirth");
      expect(shared.get("direction")).toBe("desc");
      expect(shared.get("limit")).toBe("5");

      /*
        **Moving the window keeps the filters**, asserted on the control the
        page renders rather than on how many rows this instance's registry
        happens to hold: a *Previous* link exists whenever the offset is past
        the start, whatever the total, so this is the one paging control a
        journey can drive without first arranging enough residents to page
        through. That the pages of a filtered set partition its rows is
        `tests/integration/resident-list.test.ts`'s, against a roster it
        controls.
      */
      await page.goto(filtered.replace("offset=0", "offset=5"));

      const previous = page.getByRole("link", { name: "Previous" });

      await expect(previous).toBeVisible();

      const back = new URL(await previous.getAttribute("href") ?? "", page.url());

      expect(back.searchParams.get("sex")).toBe("FEMALE");
      expect(back.searchParams.get("ageGroup")).toBe("ADULT");
      expect(back.searchParams.get("status")).toBe("ACTIVE");
      expect(back.searchParams.get("sort")).toBe("dateOfBirth");
      expect(back.searchParams.get("direction")).toBe("desc");

      /*
        **And changing the order keeps the filters and resets the window**,
        driven through the control: the sort heading is a link, so what it
        carries is visible in the address it goes to.
      */
      await page.goto(filtered);
      await page.getByRole("link", { name: "Sort by name" }).click();
      await page.waitForURL(/sort=name/);

      const resorted = new URL(page.url()).searchParams;

      expect(resorted.get("sex")).toBe("FEMALE");
      expect(resorted.get("ageGroup")).toBe("ADULT");
      expect(resorted.get("status")).toBe("ACTIVE");
      // Page one of a new order, because page three of one ordering is not
      // page three of another.
      expect(resorted.has("offset")).toBe(false);

      /*
        #79, second claim: **column visibility persists in the browser only.**

        The one control on this screen that changes no address. So the
        assertions are in three parts: the column goes, the URL does not
        change, and another browser does not inherit the choice.
      */
      const addressBeforeHiding = page.url();
      const rowsBeforeHiding = await codesOnFilteredPage();

      await page.getByRole("button", { name: /^Columns/ }).click();
      await page
        .getByRole("menuitemcheckbox", { name: "Date of birth", exact: true })
        .click();
      await page.keyboard.press("Escape");

      /*
        The heading is gone and the table is one column narrower — the cells
        are not rendered, rather than hidden from a table that still holds
        them.

        Counted rather than matched by name, and the count is the assertion:
        a heading located by its words would pass vacuously if the words moved
        (the sortable headings carry an `aria-label` of "Sort by …", so their
        accessible name is not the column's label), and six of seven is a
        claim that cannot be satisfied by a table that failed to render.
      */
      await expect(page.getByRole("columnheader")).toHaveCount(6);
      await expect(
        page.getByRole("link", { name: "Sort by date of birth" }),
      ).toHaveCount(0);
      // The name column is still there, and is still the way into the record:
      // it is the one column §50's table will not let a reader hide.
      await expect(page.getByRole("link", { name: "Sort by name" })).toHaveCount(1);
      // And the address did not move, which is the whole of "in the browser
      // only": there is nothing in this URL for a colleague to receive.
      expect(page.url()).toBe(addressBeforeHiding);
      expect(page.url()).not.toContain("column");

      // It survives a reload, because a choice that reset on every navigation
      // would not be a choice.
      await page.reload();
      await expect(page.getByRole("columnheader")).toHaveCount(6);
      // The rows did not change with it: the same residents, one column
      // narrower. Which is the criterion said out loud — column visibility
      // touches which columns render and never which rows are fetched.
      expect(await codesOnFilteredPage()).toEqual(rowsBeforeHiding);
      await expect(page.getByRole("button", { name: /1 hidden/ })).toBeVisible();

      /*
        **And the recipient of the shared link gets their own columns.** A
        second browser context is a second browser as far as storage is
        concerned, so this is the colleague opening the address the sender was
        looking at: the sender's filters, sort and page apply, and the sender's
        hidden column does not.
      */
      const colleague = await signedInAt(
        browser,
        session.enabledHostname,
        employeeActor,
      );

      try {
        const theirPage = await colleague.newPage();

        await theirPage.goto(filtered);
        // All seven columns: the sender's choice was theirs alone.
        await expect(theirPage.getByRole("columnheader")).toHaveCount(7);
        await expect(
          theirPage.getByRole("link", { name: "Sort by date of birth" }),
        ).toHaveCount(1);
        // The filters did travel, which is the other half of the same
        // criterion.
        await expect(
          theirPage.getByRole("cell", { name: "Minor", exact: true }),
        ).toHaveCount(0);
        expect(await theirPage.locator("tbody tr td:first-child span").allInnerTexts())
          .toEqual(firstLoad);
      } finally {
        await colleague.close();
      }

      // Put it back, so the run leaves the fixture browser as it found it and
      // the *Show all* control is exercised at least once.
      await page.getByRole("button", { name: /^Columns/ }).click();
      await page.getByRole("menuitem", { name: "Show all columns" }).click();
      await expect(page.getByRole("columnheader")).toHaveCount(7);
    } finally {
      await tenant.close();
    }
  });

  /**
   * #79's third claim: **a barangay user sees no barangay selector, and a
   * municipality-wide user does** (§52, §61).
   *
   * Its own test because it is about two accounts rather than about a record:
   * the barangay employee the journey above drives as, and the fixture
   * administrator, whose scope is the whole municipality. Neither half needs a
   * resident — the control is on the page whether or not the registry has rows
   * in it — so this registers nothing and leaves nothing behind.
   *
   * It asserts what a *person* sees. That a barangay actor's rows stay their
   * barangay's however the address is hand-edited is the query's property and
   * is asserted against real Postgres in
   * `tests/integration/resident-list.test.ts`; hiding a control is never what
   * stops anybody (CODING_STANDARDS 1.6).
   */
  test("offers §52's barangay filter to a municipality-wide reader and to no barangay one", async ({
    browser,
  }) => {
    const platform = await signedInAtPlatform(browser);

    try {
      await writeMunicipalityFlag(platform, {
        key: CAPABILITY,
        municipalityId: await enabledMunicipalityId(platform),
        environment: session.environment,
        enabled: true,
      });
    } finally {
      await platform.close();
    }

    const employeeContext = await signedInAt(
      browser,
      session.enabledHostname,
      employeeActor,
    );

    try {
      const page = await employeeContext.newPage();

      await page.goto(REGISTRY);
      await expect(
        page.getByRole("heading", { name: "Residents", level: 1 }),
      ).toBeVisible();

      // Absent, not disabled: every row they can reach is in their barangay
      // already, so there is no choice to offer (§52).
      await expect(page.locator("#filter-barangay")).toHaveCount(0);
      // The rest of §52 is theirs — they narrow within their own barangay.
      await expect(page.locator("#filter-age-group")).toHaveCount(1);
      await expect(page.locator("#filter-sex")).toHaveCount(1);
    } finally {
      await employeeContext.close();
    }

    const adminContext = await signedInAt(
      browser,
      session.enabledHostname,
      session.actor,
    );

    try {
      const page = await adminContext.newPage();

      await page.goto(REGISTRY);
      await expect(
        page.getByRole("heading", { name: "Residents", level: 1 }),
      ).toBeVisible();

      await expect(page.locator("#filter-barangay")).toHaveCount(1);

      // Opened, because the options are Radix's and are not in the DOM until
      // it is: the roster is this municipality's own barangays, which is what
      // §52's "municipality-wide filters" needs and what the registry answered
      // with.
      await page.locator("#filter-barangay").click();
      await expect(page.getByRole("option", { name: "Any barangay" })).toBeVisible();
      expect(
        (await page.getByRole("option").allInnerTexts()).length,
        "the barangay selector offered nothing but the unfiltered option",
      ).toBeGreaterThan(1);
    } finally {
      await adminContext.close();
    }
  });
});

/**
 * The half that needs no credential, so the nightly run keeps proving it: the
 * registry and the registration form are behind a session like every other
 * tenant surface.
 *
 * A weaker claim than the signed-in journey above — the proxy redirects before
 * anything is resolved — but it is the one that would break silently if
 * `/residents` were ever added to `PROXY_UNGATED_ROUTE_PATTERNS`, and these are
 * the surfaces that write and read resident data.
 */
test("a visitor with no session cannot reach the registration form", async ({ page }) => {
  await page.goto(FORM);

  await expect(page).toHaveURL(/\/sign-in/);
  await expect(
    page.getByRole("heading", { name: "Register a resident", level: 1 }),
  ).toHaveCount(0);
});

test("a visitor with no session cannot reach the registry", async ({ page }) => {
  await page.goto(REGISTRY);

  await expect(page).toHaveURL(/\/sign-in/);
  await expect(page.getByRole("heading", { name: "Residents", level: 1 })).toHaveCount(0);
});
