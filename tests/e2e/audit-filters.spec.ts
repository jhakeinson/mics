import { randomBytes } from "node:crypto";

import type { Page } from "@playwright/test";

import { RESIDENT_REGISTRY_FLAG } from "../../src/modules/residents/capability";
import { residentCalendarToday } from "../../src/modules/residents/calendar";

import { expect, test } from "./fixtures/tenant";
import {
  actorUserId,
  clerkSessionConfig,
  municipalityIdFor,
  signedInAt,
  signedInAtPlatform,
  writeMunicipalityFlag,
} from "./fixtures/clerk-session";

/**
 * Ticket 107 in a browser (PRD §46, §50.1, §61, §82): a municipality's audit
 * viewer narrowed by **actor** and by **date**, with the narrowing in the
 * address and the entries coming back from the server.
 *
 * The claim this run makes that no other suite can. The integration suite
 * proves the route narrows in SQL, counts the narrowed set and refuses to let
 * a barangay filter widen a scope; the unit suite proves the address and the
 * schema are each other's inverse. What only a browser shows is the loop
 * closing: a mutation made through the real form writes an entry, a control on
 * the viewer pushes a *URL*, the server answers that URL, and the reader is
 * shown their own event and then — with one date changed — an empty page that
 * still says what was asked.
 *
 * The last of those is the criterion easiest to satisfy wrongly. A screen that
 * reset its filters on an empty answer, or rendered an error boundary, would
 * pass every assertion about the narrowed case; this run checks the address and
 * the controls after the answer is empty.
 *
 * It leaves a resident behind in whatever database the run points at, which is
 * the Neon **dev** branch (`playwright.config.ts` reads `.env`), for the reason
 * `resident-registration.spec.ts` gives: §47 makes a resident soft-deleted and
 * never removed. The surname is random per run, so the record this run asserts
 * on is distinguishable from a municipality's real data and from the previous
 * run's — which matters more here than anywhere, because the trail is shared
 * and only grows.
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so this file
 * skips there. To run it against the Clerk development instance:
 *
 * 1. The ordinary fixture user of `E2E_CLERK_USER_EMAIL`: a `super_admin`
 *    (§21.1, Clerk public metadata `micsPlatformRole`), which is what switches
 *    `resident_registry` on for the tenant through §36's administration API.
 *    The flag defaults off for every municipality (CODING_STANDARDS 5.2).
 * 2. **A barangay administrator**, named by
 *    `E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL`: an `org:barangay_admin` of
 *    `E2E_ENABLED_TENANT_HOSTNAME`'s municipality (§21.2) whose mirror row
 *    carries a `barangay_id` (§22.1, §56.1).
 *
 *    It has to be this role, and for the reason ticket 105's spec gives:
 *    registering needs a scope naming **one** barangay, so a `municipal_admin`
 *    is refused by design, and reading the trail needs `org:audit:read`, which
 *    an `org:barangay_employee` does not hold. The barangay administrator is
 *    the one role in §21.3's matrix holding both — which also makes this run
 *    the honest one for the barangay-scoped reader: the viewer they are shown
 *    offers no barangay selector at all, and this file asserts that too.
 *    The `super_admin` of (1) is also an `org:municipal_admin` of the same
 *    municipality, and the third test below reads the trail as *them* — which
 *    is the municipality-wide reader, the only one offered §46's barangay
 *    selector at all. Two scopes, one file, because the criterion is about the
 *    municipality's viewer and the two readers see different controls on it.
 * 3. That municipality seeded (`pnpm db:seed`), attached to its Clerk
 *    organization — the seed leaves `clerk_org_id` null and §20 refuses a
 *    tenant that has none — and holding at least one `ACTIVE` barangay.
 * 4. The membership **mirrored, with the barangay set** (§16.2): a tenant
 *    request whose actor has no `users` row is refused as `NOT_MIRRORED`, and
 *    one whose row has no `barangay_id` resolves to no scope at all, which
 *    denies rather than widens (CODING_STANDARDS 1.4).
 *
 * `docs/runbooks/e2e.md` is how to satisfy that list against the instance in
 * front of you — finding or creating the user with the `clerk` CLI rather than
 * reusing an id that may have gone stale, and why the webhook relay runs beside
 * every run.
 *
 * ## One failure that is not this suite's
 *
 * `page.goto: net::ERR_NETWORK_CHANGED` on the `/sign-in?__clerk_ticket=…` hop
 * is Chromium's network stack reacting to the host's interfaces moving under
 * it, and it is what every sign-in here goes through. It is not an application
 * fault or a stale fixture — run it again.
 */

/** The capability, imported rather than spelled again — see
 * `resident-registration.spec.ts` for why it comes from `./capability`. */
const CAPABILITY = RESIDENT_REGISTRY_FLAG;

const FORM = "/residents/new";
const VIEWER = "/audit";

function barangayAdmin(env: NodeJS.ProcessEnv): string | null {
  return env.E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL || null;
}

const config = clerkSessionConfig(process.env);
const administratorActor = barangayAdmin(process.env);

/**
 * A surname nobody in a municipality has — random letters, one per record this
 * file registers.
 *
 * Random rather than timestamped, for `resident-registration.spec.ts`'s reason:
 * two surnames built from one word and two nearby timestamps are a trigram
 * match over §42's threshold, so once duplicate detection is on for this
 * municipality the registration is warned about the *previous* run's resident
 * and never reaches the record page.
 */
function surname(): string {
  return randomBytes(12)
    .toString("base64url")
    .replace(/[^A-Za-z]/g, "")
    .padEnd(10, "x")
    .slice(0, 10);
}

const DATE_OF_BIRTH = "1990-01-15";
const FIRST_NAME = "Juana";

/**
 * A day long before this municipality existed, used as *both* ends of a range
 * that must match nothing.
 *
 * Both ends, rather than an open one: an open upper end would include today
 * and the run's own entry, and the case is about a combination that matches
 * nothing while still saying what was asked.
 */
const LONG_AGO = "2000-01-01";

test.describe("§46's viewer, narrowed", () => {
  test.skip(
    config === null || administratorActor === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL, " +
      "E2E_ENABLED_TENANT_HOSTNAME, E2E_DISABLED_TENANT_HOSTNAME and " +
      "E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL (see the header of this file). " +
      "The nightly workflow holds no credential.",
  );

  /**
   * Serial, and the timeout is why these are not simply quick.
   *
   * `fullyParallel` is on (`playwright.config.ts`), and run side by side the
   * three contend for the same things: the same municipality's
   * `resident_registry` row, which the hook writes before any of them starts,
   * and the same Clerk fixture accounts, which they sign in as. Several
   * sign-ins, an administration write, a registration apiece and a server round
   * trip per filter is more than Playwright's default thirty seconds allows —
   * each impersonation ticket is a round trip to Clerk and back through
   * ClerkJS.
   */
  test.describe.configure({ mode: "serial", timeout: 240_000 });

  /** Narrowed for the tests below; `test.skip` above is what makes them safe. */
  const session = config!;
  const administrator = administratorActor!;

  /**
   * Picks a value out of one of the form's selects — Radix's, so the options
   * are not in the DOM until the trigger is opened, which is also what a clerk
   * does.
   */
  async function choose(page: Page, trigger: string, option: string | RegExp): Promise<void> {
    await page.locator(trigger).click();
    await page.getByRole("option", { name: option }).click();
  }

  /** Registers one resident and returns the surname it can be found by. */
  async function register(page: Page): Promise<string> {
    const lastName = surname();

    await page.goto(FORM);
    await expect(
      page.getByRole("heading", { name: "Register a resident", level: 1 }),
    ).toBeVisible();

    await page.locator("#resident-firstName").fill(FIRST_NAME);
    await page.locator("#resident-lastName").fill(lastName);
    await page.locator("#resident-dateOfBirth").fill(DATE_OF_BIRTH);
    await choose(page, "#resident-sex", "Female");
    await choose(page, "#resident-civilStatus", "Single");

    await page.getByRole("button", { name: "Register resident" }).click();
    await page.waitForURL(/\/residents\/[0-9a-f-]{36}$/, { timeout: 30_000 });

    return lastName;
  }

  /**
   * The capability, switched on deliberately once for the file — ticket 105's
   * spec argues the shape. The flag defaults off for every municipality, so
   * "on" has to be a state this run established rather than one it inherited
   * (CODING_STANDARDS 5.2, §36).
   *
   * §46's viewer itself is **not** gated: ticket 102 took the
   * `advanced_reports` gate off the trail (ADR-0023). The registry is switched
   * on because this run needs to *write* an entry through the registration
   * form, not to read one.
   */
  test.beforeAll(async ({ browser }) => {
    const platform = await signedInAtPlatform(browser, session.actor);

    try {
      await writeMunicipalityFlag(platform, {
        key: CAPABILITY,
        municipalityId: await municipalityIdFor(platform, session.enabledHostname),
        environment: session.environment,
        enabled: true,
      });
    } finally {
      await platform.close();
    }
  });

  test("narrows to one actor and to one day, and keeps both in the address", async ({
    browser,
  }) => {
    const tenant = await signedInAt(browser, session.enabledHostname, administrator);

    try {
      const page = await tenant.newPage();
      const lastName = await register(page);
      // The Clerk id this run acted as — what §46 names an actor by, because
      // §16.2's mirror holds no name (ticket 103), and therefore what the
      // filter's options are labelled with.
      const clerkUserId = await actorUserId(administrator);

      await page.goto(VIEWER);
      await expect(page.getByRole("heading", { name: "Audit trail", level: 1 })).toBeVisible();

      const entries = page.getByTestId("audit-entry");

      // The registration is on the unfiltered first page, because the trail is
      // newest first and this run just wrote it.
      await expect(entries.filter({ hasText: lastName }).first()).toBeVisible();

      /*
        §46's actor filter. The option is this run's own Clerk id, which is
        what makes the assertion afterwards about *this* entry rather than
        about a page that happened to still hold twenty rows.
      */
      await choose(page, "#filter-actor", new RegExp(clerkUserId));
      await page.waitForURL(/[?&]actor=user%3Auser_/, { timeout: 30_000 });

      // The address is the state (CODING_STANDARDS 6.5): the narrowing is in
      // the URL and nowhere else, so this page is a link somebody can send.
      expect(new URL(page.url()).searchParams.get("actor")).toBe(`user:${clerkUserId}`);
      await expect(entries.filter({ hasText: lastName }).first()).toBeVisible();

      /*
        A date range on top of it, both ends the same day: §46's "inclusive of
        its bounds" read as a reader means it — today, where the municipality
        is, which is the calendar the entries' own times are printed in.
      */
      const today = residentCalendarToday();

      await page.locator("#filter-recorded-from").fill(today);
      await page.waitForURL(new RegExp(`recordedFrom=${today}`), { timeout: 30_000 });
      await page.locator("#filter-recorded-to").fill(today);
      await page.waitForURL(new RegExp(`recordedTo=${today}`), { timeout: 30_000 });

      // Both filters together, and the entry is still there: an entry written
      // minutes ago is inside a range whose two ends are today.
      const narrowed = new URL(page.url());

      expect(narrowed.searchParams.get("actor")).toBe(`user:${clerkUserId}`);
      expect(narrowed.searchParams.get("recordedFrom")).toBe(today);
      expect(narrowed.searchParams.get("recordedTo")).toBe(today);
      await expect(entries.filter({ hasText: lastName }).first()).toBeVisible();

      /*
        A reload returns the same rows, because the server answered the
        address rather than a client holding a list (§50.1, §82). Asserted by
        navigating to the URL afresh rather than by `reload`, which is what a
        colleague following a link actually does.
      */
      await page.goto(narrowed.toString());
      await expect(entries.filter({ hasText: lastName }).first()).toBeVisible();

      // A barangay-scoped reader is offered no barangay selector: every value
      // but their own would answer with nothing, because the filter is `and`-ed
      // on top of their scope rather than replacing it (§22.1, §61).
      await expect(page.locator("#filter-barangay")).toHaveCount(0);
    } finally {
      await tenant.close();
    }
  });

  test("renders an empty page that still shows what was asked", async ({ browser }) => {
    const tenant = await signedInAt(browser, session.enabledHostname, administrator);

    try {
      const page = await tenant.newPage();

      await register(page);

      const clerkUserId = await actorUserId(administrator);

      await page.goto(VIEWER);
      await choose(page, "#filter-actor", new RegExp(clerkUserId));
      await page.waitForURL(/[?&]actor=user%3Auser_/, { timeout: 30_000 });

      // A day before this municipality existed, at both ends — so the
      // combination matches nothing while each half on its own matches
      // something.
      await page.locator("#filter-recorded-from").fill(LONG_AGO);
      await page.waitForURL(new RegExp(`recordedFrom=${LONG_AGO}`), { timeout: 30_000 });
      await page.locator("#filter-recorded-to").fill(LONG_AGO);
      await page.waitForURL(new RegExp(`recordedTo=${LONG_AGO}`), { timeout: 30_000 });

      // Not an error boundary and not a silent reset to everything.
      await expect(page.getByTestId("audit-entry")).toHaveCount(0);
      await expect(page.getByText("No entries match these filters.")).toBeVisible();

      /*
        And the page still says what was asked — which is the half a screen
        that reset itself would fail. The address carries all three filters,
        the controls are still on screen holding them, and the way out is a
        link rather than a browser button.
      */
      const asked = new URL(page.url());

      expect(asked.searchParams.get("actor")).toBe(`user:${clerkUserId}`);
      expect(asked.searchParams.get("recordedFrom")).toBe(LONG_AGO);
      expect(asked.searchParams.get("recordedTo")).toBe(LONG_AGO);

      await expect(page.locator("#filter-recorded-from")).toHaveValue(LONG_AGO);
      await expect(page.locator("#filter-recorded-to")).toHaveValue(LONG_AGO);
      await expect(page.locator("#filter-actor")).toContainText(clerkUserId);

      // Clearing them is an address too, and it brings the trail back.
      await page.getByRole("link", { name: "Clear the filters" }).click();
      await page.waitForURL((url) => !url.searchParams.has("actor"), { timeout: 30_000 });
      await expect(page.getByTestId("audit-entry").first()).toBeVisible();
    } finally {
      await tenant.close();
    }
  });

  /**
   * The **municipality-wide** reader, whose viewer is a different screen from
   * the two above: they are offered §46's barangay selector, and their actor
   * roster is the municipality's rather than one unit's.
   *
   * What this asserts about the barangay filter is deliberately modest — that
   * the control exists for this reader and that choosing a unit puts it in the
   * address — because *which* entries a barangay narrows to is a property of
   * the query, and `tests/integration/audit-trail-filters.test.ts` is where it
   * is proved against known rows. What only a browser can show is that the
   * control is there at all for one scope and absent for the other, which is a
   * decision made on the server from the reader's scope (§22.1, §61) and is
   * exactly the sort of thing a rendering test asserts about the wrong reader.
   *
   * The entry it reads is written by the barangay administrator, so the actor
   * filter is exercised over somebody who is **not** the reader — which a
   * single-scope run cannot do, and which is what makes the municipality-wide
   * roster more than a list of one.
   */
  test("offers a municipality-wide reader the barangay selector, and the trail's other actors", async ({
    browser,
  }) => {
    const author = await signedInAt(browser, session.enabledHostname, administrator);
    let lastName = "";

    try {
      lastName = await register(await author.newPage());
    } finally {
      await author.close();
    }

    const reader = await signedInAt(browser, session.enabledHostname, session.actor);

    try {
      const page = await reader.newPage();
      const authorClerkUserId = await actorUserId(administrator);

      await page.goto(VIEWER);
      await expect(page.getByRole("heading", { name: "Audit trail", level: 1 })).toBeVisible();

      // The control a barangay-scoped reader is not offered (the first test
      // asserts its absence for them).
      await expect(page.locator("#filter-barangay")).toBeVisible();

      /*
        Somebody else's entry, narrowed to by them: the roster this reader is
        offered is the municipality's, so it names an actor who is not the
        person reading.
      */
      const entries = page.getByTestId("audit-entry");

      await expect(entries.filter({ hasText: lastName }).first()).toBeVisible();
      await choose(page, "#filter-actor", new RegExp(authorClerkUserId));
      await page.waitForURL(/[?&]actor=user%3Auser_/, { timeout: 30_000 });

      expect(new URL(page.url()).searchParams.get("actor")).toBe(`user:${authorClerkUserId}`);
      await expect(entries.filter({ hasText: lastName }).first()).toBeVisible();

      /*
        And the barangay, on top of it. The option is chosen by position rather
        than by name because which barangay this run's author is posted to is a
        fixture's business and not this file's; what is asserted is that the
        choice reaches the address, and therefore the query.
      */
      await page.locator("#filter-barangay").click();
      await page.getByRole("option").nth(1).click();
      await page.waitForURL(/[?&]barangayId=[0-9a-f-]{36}/, { timeout: 30_000 });

      const narrowed = new URL(page.url());

      expect(narrowed.searchParams.get("actor")).toBe(`user:${authorClerkUserId}`);
      expect(narrowed.searchParams.get("barangayId")).toMatch(/^[0-9a-f-]{36}$/);
      // Whichever unit that was, the screen is a page rather than a failure:
      // either the entries of that barangay, or the empty state that still
      // says what was asked.
      await expect(page.locator("#filter-barangay")).toBeVisible();
    } finally {
      await reader.close();
    }
  });
});
