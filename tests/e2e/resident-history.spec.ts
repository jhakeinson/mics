import { randomBytes } from "node:crypto";

import type { Page } from "@playwright/test";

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
 * Ticket 105 in a browser (PRD §46, §39, §21.3, §22.1): a barangay
 * administrator registers a resident, corrects the record twice, and reads
 * back — on the record's own page — a change history naming which field each
 * correction moved and what it moved from.
 *
 * The claim this run makes that no other suite can. The integration suite
 * proves the route answers the entries and refuses everybody else; the unit
 * suite proves the section renders a payload it is handed. What only a browser
 * shows is the loop closing: two corrections made through the real form, over
 * HTTP, each committing an audit row in the same transaction as the update it
 * describes (§84), and then a server render of the record's page on which both
 * of them are legible — with the field labels a clerk reads rather than the
 * column names the diff was written in (ticket 104).
 *
 * The second test is §21.3's asymmetry, which is the criterion a rendering
 * test cannot reach: the *same record*, read by the barangay **employee** who
 * registered residents in `resident-registration.spec.ts`. They hold
 * `org:resident:read` and not `org:audit:read`, so the record is theirs to
 * read and its history is not — absent, rather than empty or disabled.
 *
 * It leaves a resident behind in whatever database the run points at, which is
 * the Neon **dev** branch (`playwright.config.ts` reads `.env`), for the reason
 * `resident-registration.spec.ts` gives: §47 makes a resident soft-deleted and
 * never removed. The surname is random per run, so the records are
 * distinguishable from a municipality's real data and from the previous run's.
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
 *    It has to be this role and no other, and the reason is the whole point of
 *    the ticket. Registering requires a scope naming **one** barangay, so a
 *    `municipal_admin` — whose scope is the municipality — is refused by
 *    design; reading the history requires `org:audit:read`, which an
 *    `org:barangay_employee` does not hold. The barangay administrator is the
 *    one role in §21.3's matrix that holds both, which is why the journey is
 *    driven as one rather than split across the two existing accounts.
 * 3. **The barangay employee** of `E2E_BARANGAY_CLERK_USER_EMAIL` —
 *    `resident-registration.spec.ts`'s own second account, unchanged — for the
 *    refusal half.
 * 4. That municipality seeded (`pnpm db:seed`), attached to its Clerk
 *    organization — the seed leaves `clerk_org_id` null and §20 refuses a
 *    tenant that has none — and holding at least one `ACTIVE` barangay.
 * 5. Both memberships **mirrored, with the barangay set** (§16.2): a tenant
 *    request whose actor has no `users` row is refused as `NOT_MIRRORED`, and
 *    one whose row has no `barangay_id` resolves to no scope at all, which
 *    denies rather than widens (CODING_STANDARDS 1.4).
 *
 * `docs/runbooks/e2e.md` is how to satisfy that list against the instance in
 * front of you — finding or creating each user with the `clerk` CLI rather
 * than reusing an id that may have gone stale, and why the webhook relay runs
 * beside every run.
 *
 * ## One failure that is not this suite's
 *
 * `page.goto: net::ERR_NETWORK_CHANGED` on the `/sign-in?__clerk_ticket=…` hop
 * is Chromium's network stack reacting to the host's interfaces moving under
 * it, and it is what every sign-in in this file goes through. It was seen
 * while this spec was being written, on a laptop, and it is not an application
 * fault, a stale fixture or a race between the tests below — run it again.
 * Everything this file can do about it is done: the capability is written once
 * for the file rather than once per test, so there is one platform sign-in
 * instead of two, and the pair is serial. `retries` is deliberately left at
 * `playwright.config.ts`'s zero for a local run, because a retry here would
 * also hide a real intermittent failure.
 */

/** The capability, imported rather than spelled again — see
 * `resident-registration.spec.ts` for why it comes from `./capability`. */
const CAPABILITY = RESIDENT_REGISTRY_FLAG;

const FORM = "/residents/new";

/**
 * The two tenant accounts this journey needs, read the way
 * `resident-registration.spec.ts` reads its own: a function over the
 * environment, so "unset" is one shape (`null`) rather than an empty string
 * that would sign nobody in and fail mid-journey.
 */
function barangayAdmin(env: NodeJS.ProcessEnv): string | null {
  return env.E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL || null;
}

function barangayEmployee(env: NodeJS.ProcessEnv): string | null {
  return env.E2E_BARANGAY_CLERK_USER_EMAIL || null;
}

const config = clerkSessionConfig(process.env);
const administratorActor = barangayAdmin(process.env);
const employeeActor = barangayEmployee(process.env);

/**
 * A surname nobody in a municipality has — random letters, one per record this
 * file registers.
 *
 * Random rather than timestamped, for `resident-registration.spec.ts`'s reason:
 * two surnames built from one word and two nearby timestamps are a trigram
 * match over §42's threshold, so once duplicate detection is on for this
 * municipality the registration is warned about the *previous* run's resident
 * and never reaches the record page.
 *
 * **A function rather than a constant, and that is not tidiness.** The two
 * tests below run in parallel and each registers a record, so a shared stem
 * with a letter appended — which this was — makes the second registration a
 * near-exact trigram match of the first one being written beside it. §42's
 * dialog would be right, and the run would fail intermittently on the surname
 * rather than on anything the ticket is about.
 */
function surname(): string {
  return randomBytes(12)
    .toString("base64url")
    .replace(/[^A-Za-z]/g, "")
    .padEnd(10, "x")
    .slice(0, 10);
}

const ORIGINAL_DATE_OF_BIRTH = "1990-01-15";
const CORRECTED_DATE_OF_BIRTH = "1990-01-16";
const ORIGINAL_FIRST_NAME = "Juana";
const CORRECTED_FIRST_NAME = "Juanita";

test.describe("a resident's change history", () => {
  test.skip(
    config === null || administratorActor === null || employeeActor === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL, " +
      "E2E_ENABLED_TENANT_HOSTNAME, E2E_DISABLED_TENANT_HOSTNAME, " +
      "E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL and E2E_BARANGAY_CLERK_USER_EMAIL " +
      "(see the header of this file). The nightly workflow holds no credential.",
  );

  /**
   * Serial, and the timeout is why the two are not simply quick.
   *
   * `fullyParallel` is on (`playwright.config.ts`), and run side by side these
   * two contend for the same things: the same municipality's
   * `resident_registry` row, which both write before they start, and the same
   * Clerk fixture accounts, which both sign in as. The pair failed
   * intermittently that way — one journey's sign-in landing in the middle of
   * the other's — and `duplicate-dialog.spec.ts` serializes its own two tests
   * for the same shape of reason. Removing the contention is the fix; the
   * alternative is a second municipality and a fourth fixture account to prove
   * nothing this ticket is about.
   *
   * Three sign-ins, an administration write, a registration and two
   * corrections is more than Playwright's default 30 seconds allows for: each
   * impersonation ticket is a round trip to Clerk and back through ClerkJS.
   */
  test.describe.configure({ mode: "serial", timeout: 240_000 });

  /** Narrowed for the tests below; `test.skip` above is what makes them safe. */
  const session = config!;
  const administrator = administratorActor!;
  const employee = employeeActor!;

  /**
   * Picks a value out of one of the form's selects — Radix's, so the options
   * are not in the DOM until the trigger is opened, which is also what a clerk
   * does.
   */
  async function choose(page: Page, field: string, option: string): Promise<void> {
    await page.locator(`#resident-${field}`).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  }

  /** Opens §39's correction form from the record's own page and saves one
   * field, landing back on the record. */
  async function correct(
    page: Page,
    field: string,
    value: string,
  ): Promise<void> {
    await page.getByRole("link", { name: "Edit resident" }).click();
    await expect(
      page.getByRole("heading", { name: "Edit resident", level: 1 }),
    ).toBeVisible();

    await page.locator(`#resident-${field}`).fill(value);
    await page.getByRole("button", { name: "Save changes" }).click();

    await page.waitForURL(/\/residents\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  }

  /**
   * The capability, switched on deliberately once for the file.
   *
   * Deliberately, because the flag defaults off for every municipality, so
   * "on" has to be a state this run established rather than one it inherited
   * (CODING_STANDARDS 5.2, §36).
   *
   * Once, in a `beforeAll`, rather than at the top of each test. It is a whole
   * extra sign-in — a platform impersonation ticket is a round trip to Clerk
   * and back through ClerkJS — and both tests want the same municipality in
   * the same state, so the second write only ever confirmed the first. It also
   * survives a filtered run: `-g` can select one test, and a hook is still the
   * file's.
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

  test("shows two corrections, naming the field each one moved", async ({ browser }) => {
    const tenant = await signedInAt(browser, session.enabledHostname, administrator);

    try {
      const page = await tenant.newPage();

      await page.goto(FORM);
      await expect(
        page.getByRole("heading", { name: "Register a resident", level: 1 }),
      ).toBeVisible();

      await page.locator("#resident-firstName").fill(ORIGINAL_FIRST_NAME);
      await page.locator("#resident-lastName").fill(surname());
      await page.locator("#resident-dateOfBirth").fill(ORIGINAL_DATE_OF_BIRTH);
      await choose(page, "sex", "Female");
      await choose(page, "civilStatus", "Single");

      await page.getByRole("button", { name: "Register resident" }).click();
      await page.waitForURL(/\/residents\/[0-9a-f-]{36}$/, { timeout: 30_000 });

      const record = page.url();

      // Two corrections, each moving a different field, so the history has
      // something to tell apart rather than two copies of one entry.
      await correct(page, "dateOfBirth", CORRECTED_DATE_OF_BIRTH);
      await correct(page, "firstName", CORRECTED_FIRST_NAME);

      await page.goto(record);

      const history = page.getByTestId("resident-history");

      await expect(history).toBeVisible();
      // `CardTitle` is a `div` throughout `src/components/ui`, as §56's roster
      // and the record's own cards render it, so this is a text assertion
      // rather than a role one.
      await expect(history.getByText("Change history")).toBeVisible();

      /*
        §46's newest-first order, and one entry per mutation: the registration
        and the two corrections. Asserted on the count of corrections rather
        than of all entries, because the dev branch is shared and a colleague's
        archive of this record would be a fourth entry that is not this run's
        subject.
      */
      const corrections = history
        .getByTestId("history-entry")
        .filter({ hasText: "Details corrected" });

      await expect(corrections).toHaveCount(2);

      // The newest is the one made last, which is what "newest first" means
      // on a page rather than in a query.
      await expect(corrections.first()).toContainText("First name");
      await expect(corrections.first()).toContainText(ORIGINAL_FIRST_NAME);
      await expect(corrections.first()).toContainText(CORRECTED_FIRST_NAME);

      /*
        The field labels are the reader's words and never the column's: the
        diff was written under `dateOfBirth` and `firstName`, and a reader is
        shown neither (ticket 104).
      */
      await expect(corrections.last()).toContainText("Date of birth");
      await expect(history).not.toContainText("dateOfBirth");
      await expect(history).not.toContainText("firstName");

      // The dates are rendered as a person reads one, from the values the
      // record actually held before and after.
      await expect(corrections.last()).toContainText("January 15, 1990");
      await expect(corrections.last()).toContainText("January 16, 1990");

      // And the registration is there too, as the entry with no before side.
      await expect(
        history.getByTestId("history-entry").filter({ hasText: "Registered" }),
      ).toHaveCount(1);

      // §46 names who acted and in what capacity. The mirror holds no name, so
      // the Clerk identifier is what a reader is given (§16.2).
      await expect(corrections.first()).toContainText("Barangay Admin at the time");
      await expect(corrections.first()).toContainText(/user_[A-Za-z0-9]+/);
    } finally {
      await tenant.close();
    }
  });

  test("offers no history at all to a barangay employee (§21.3)", async ({ browser }) => {
    const owner = await signedInAt(browser, session.enabledHostname, administrator);
    let record = "";

    try {
      const page = await owner.newPage();

      await page.goto(FORM);
      await page.locator("#resident-firstName").fill(ORIGINAL_FIRST_NAME);
      await page.locator("#resident-lastName").fill(surname());
      await page.locator("#resident-dateOfBirth").fill(ORIGINAL_DATE_OF_BIRTH);
      await choose(page, "sex", "Female");
      await choose(page, "civilStatus", "Single");
      await page.getByRole("button", { name: "Register resident" }).click();
      await page.waitForURL(/\/residents\/[0-9a-f-]{36}$/, { timeout: 30_000 });

      record = new URL(page.url()).pathname;

      await expect(page.getByTestId("resident-history")).toBeVisible();
    } finally {
      await owner.close();
    }

    const reader = await signedInAt(browser, session.enabledHostname, employee);

    try {
      const page = await reader.newPage();
      const response = await page.goto(record);

      // The record itself is theirs to read — this is the section being
      // withheld rather than the page refusing them.
      expect(response?.status()).toBe(200);
      await expect(page.getByText(/RES-\d{6}/)).toBeVisible();

      // Absent, not empty and not disabled: they hold `org:resident:read` and
      // not `org:audit:read`, and the endpoint refuses them independently
      // (§63, CODING_STANDARDS 1.6).
      await expect(page.getByTestId("resident-history")).toHaveCount(0);
    } finally {
      await reader.close();
    }
  });
});
