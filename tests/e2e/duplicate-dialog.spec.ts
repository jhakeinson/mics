import { randomBytes } from "node:crypto";

import type { Browser, Page } from "@playwright/test";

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
 * Ticket #93 in a browser (PRD §42, §43, §44, §45): a barangay clerk registers
 * a resident, registers the same person again, and is stopped by §43's dialog
 * instead of filing a second record — with the details they typed beside the
 * existing record's, the reasons for the match in words, and the three choices
 * §43 draws. All three are exercised: the link to the existing record, the
 * cancel that leaves every field as it was typed, and the "different person"
 * that completes the save.
 *
 * The claim this run makes that no other suite can. The integration suite
 * proves the route answers `DUPLICATES_FOUND` instead of writing a row, that
 * the candidate carries §43's fields and no others, and that a cross-barangay
 * pair is filed `PENDING` rather than decided
 * (`tests/integration/duplicate-detection.test.ts`); the unit suite proves the
 * comparison renders the right words and withholds the right link
 * (`tests/unit/duplicate-dialog.test.tsx`). What only a browser shows is the
 * loop closing: a `200` that saved nothing turning into a modal over a form
 * that is still holding everything the clerk typed, a second submission
 * carrying the ids of the candidates they actually read, and a `201` landing
 * on a record that did not exist a moment ago.
 *
 * **The form surviving a cancel is asserted on the inputs themselves**, field
 * by field, rather than on the dialog closing. Re-typing a whole registration
 * because the system was unsure is the behaviour that teaches clerks to work
 * around the registry (§7's story 6), and it is the one part of §43 that can
 * regress without anything else looking wrong.
 *
 * The cross-barangay half of §43 — no "View existing record" for a candidate
 * the clerk has no scope over, and a proceed that does not claim to have
 * settled it — is *not* here. It needs two barangay employees of one
 * municipality, each with their own mirrored scope, and arranging the second
 * account is a fixture this run would have to mint on a shared instance. Both
 * halves are covered where the actor's scope is a value rather than a session:
 * `tests/integration/duplicate-detection.test.ts` for the payload and the
 * `PENDING` row, `tests/unit/duplicate-dialog.test.tsx` for the withheld link
 * and the copy.
 *
 * It leaves residents behind in whatever database the run points at, which is
 * the branch `.env` names (`playwright.config.ts` reads it). That is accepted
 * for `resident-registration.spec.ts`'s reason: §47 makes a resident
 * soft-deleted and never removed, so tidying up would be the suite exercising
 * an archive this spec is not about. Every record carries a random surname no
 * municipality uses, so the run's own rows stay distinguishable from a
 * municipality's real data — and from the previous run's, which is a
 * constraint this spec has that the others do not (see `SURNAME`).
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so this file
 * skips there. To run it against the Clerk development instance:
 *
 * 1. The ordinary fixture user of `E2E_CLERK_USER_EMAIL`: a `super_admin`
 *    (§21.1, Clerk public metadata `micsPlatformRole`), which is what switches
 *    **both** capabilities on for the tenant through §36's administration API.
 *    `duplicate_detection` defaults off for every municipality
 *    (CODING_STANDARDS 5.2) and `resident_registry` does too, so without this
 *    there is no form to reach and no matching to be warned by.
 * 2. **A second user**, named by `E2E_BARANGAY_CLERK_USER_EMAIL`: an
 *    `org:barangay_employee` of `E2E_ENABLED_TENANT_HOSTNAME`'s municipality
 *    (§21.2), whose mirror row carries a `barangay_id` (§22.1, §56.1). It has
 *    to be a second account and not the fixture administrator: registration
 *    requires a scope naming one barangay, and a `municipal_admin`'s scope is
 *    the whole municipality, so they are refused by design.
 * 3. That municipality seeded (`pnpm db:seed`), attached to its Clerk
 *    organization — the seed leaves `clerk_org_id` null and §20 refuses a
 *    tenant that has none — and holding at least one `ACTIVE` barangay.
 * 4. The employee's membership **mirrored, with the barangay set** (§16.2).
 *    The membership webhook writes the row; the barangay is assigned through
 *    §56.1's screen or by setting `users.barangay_id` directly.
 *
 * `docs/runbooks/e2e.md` is how to satisfy that list against the instance in
 * front of you — finding or creating each user with the `clerk` CLI rather
 * than reusing an id that may have gone stale, and why the webhook relay runs
 * beside every run.
 */

/**
 * The two capabilities, imported rather than spelled again: each constant
 * exists so its key has one declaration, and a copy here would drift the day
 * §88 renames one. Imported from the narrow `capability` files and not the
 * module barrels, which would pull the database client into the harness.
 */
const REGISTRY = RESIDENT_REGISTRY_FLAG;
const DETECTION = DUPLICATE_DETECTION_FLAG;

const FORM = "/residents/new";
/** The shape `resident_code` is allocated in (ADR-0003, §43). */
const RESIDENT_CODE = /RES-\d{6}/;
/** The system's own id, which nothing the browser typed appears in. */
const RESIDENT_URL =
  /\/residents\/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function barangayEmployee(env: NodeJS.ProcessEnv): string | null {
  return env.E2E_BARANGAY_CLERK_USER_EMAIL || null;
}

const config = clerkSessionConfig(process.env);
const employee = barangayEmployee(process.env);

/**
 * A surname nobody in a municipality has — random letters, and **not** a word
 * with a timestamp on it.
 *
 * The distinction is this spec's own trap, and it is worth stating because it
 * is the mistake §42 is designed to catch. `Playwright-1789152357780` and
 * `Playwright-1789155948120` normalize to two strings that share a word and
 * most of a number, which is a trigram similarity well over
 * `RESIDENT_NAME_SIMILARITY_THRESHOLD` — so a run using the other specs'
 * convention would be warned about *the previous run's* residents on its very
 * first registration, and the "no candidates, no dialog" claim would fail for
 * a reason that has nothing to do with the code. Random letters share nothing
 * but the first name.
 *
 * Per run rather than per test, because every registration below is
 * deliberately the *same person*: the surname is what keeps this run's pairs
 * apart from the last one's, and from the `NOT_DUPLICATE` rows the last one
 * recorded — which would otherwise keep detection quiet about exactly the pair
 * this run needs it to raise (§7's story 10).
 */
const SURNAME = randomBytes(12)
  .toString("base64url")
  .replace(/[^A-Za-z]/g, "")
  .padEnd(10, "x")
  .slice(0, 10);

/** The person this run registers, twice on purpose. */
const RESIDENT = {
  firstName: "Juan",
  dateOfBirth: "1990-01-15",
  sex: "Male",
  civilStatus: "Single",
} as const;

test.describe("§43's duplicate dialog on the registration form", () => {
  test.skip(
    config === null || employee === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL, " +
      "E2E_ENABLED_TENANT_HOSTNAME, E2E_DISABLED_TENANT_HOSTNAME and " +
      "E2E_BARANGAY_CLERK_USER_EMAIL (see the header of this file). The " +
      "nightly workflow holds no credential.",
  );

  /**
   * Serial, because the two tests want the same capability in two different
   * states for the same municipality. `fullyParallel` is on
   * (`playwright.config.ts`), so without this the second test's write would
   * land in the middle of the first test's journey.
   */
  test.describe.configure({ mode: "serial", timeout: 240_000 });

  /** Narrowed for the tests below; `test.skip` above is what makes them safe. */
  const session = config!;
  const employeeActor = employee!;

  /**
   * Detection off for the tenant when this file is done with it, whether its
   * tests passed or failed.
   *
   * Not tidiness. `duplicate_detection` is instance state on a shared
   * municipality, `playwright.config.ts` runs files in parallel, and a run
   * that left it on would leave **every other spec registering a resident**
   * matching the residents this one wrote — which is how a failure here turns
   * into a failure in `resident-registration.spec.ts` that has nothing to do
   * with either ticket. Off is also the default every municipality starts at
   * (CODING_STANDARDS 5.2), so this restores rather than imposes.
   */
  test.afterAll(async ({ browser }) => {
    await setDetection(browser, false);
  });

  /**
   * Puts the tenant in the state a test needs: the registry always on, and
   * detection in the state under test.
   *
   * Written deliberately rather than assumed, because both flags default off
   * for every municipality (CODING_STANDARDS 5.2, §36) — so "on" and "off" are
   * both states this run established.
   *
   * The run therefore ends with detection **off** for the tenant, which is not
   * a state left untidy: off is the default every municipality starts at, and
   * a run that left the capability on would be the one that had changed
   * something for whoever browses that tenant next.
   */
  async function setDetection(browser: Browser, enabled: boolean): Promise<void> {
    const platform = await signedInAtPlatform(browser, session.actor);

    try {
      const municipalityId = await municipalityIdFor(
        platform,
        session.enabledHostname,
      );

      for (const [key, value] of [
        [REGISTRY, true],
        [DETECTION, enabled],
      ] as const) {
        await writeMunicipalityFlag(platform, {
          key,
          municipalityId,
          environment: session.environment,
          enabled: value,
        });
      }
    } finally {
      await platform.close();
    }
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

  /** The registration form, filled with this run's one person. */
  async function fillTheForm(page: Page): Promise<void> {
    await page.goto(FORM);
    await expect(
      page.getByRole("heading", { name: "Register a resident", level: 1 }),
    ).toBeVisible();

    await page.locator("#resident-firstName").fill(RESIDENT.firstName);
    await page.locator("#resident-lastName").fill(SURNAME);
    await page.locator("#resident-dateOfBirth").fill(RESIDENT.dateOfBirth);
    await choose(page, "sex", RESIDENT.sex);
    await choose(page, "civilStatus", RESIDENT.civilStatus);
  }

  const submitTheForm = (page: Page) =>
    page.getByRole("button", { name: "Register resident" }).click();

  /**
   * §43's readable code and the barangay the record was filed in, both read
   * off the record's own page.
   *
   * Read rather than asserted against a constant. Which barangay the clerk's
   * mirror row names is instance state — `docs/runbooks/e2e.md` assigns
   * whichever `ACTIVE` barangay the municipality has — so a spec naming one
   * would be pinned to the setup that happened to run last. What the criterion
   * is about is that the *same* two values reach the dialog, and that is a
   * claim this run can make without knowing either in advance.
   */
  async function recordOn(page: Page): Promise<{ code: string; barangay: string }> {
    // The header's whole line — `Resident code RES-000123 · Barangay San
    // Roque` — located by the words around the code rather than by the code,
    // which Playwright resolves to the `<code>` element holding it alone.
    const line = await page.getByText(/Resident code/).first().innerText();
    const code = line.match(RESIDENT_CODE);
    const barangay = line.match(/·\s*Barangay\s+(\S.*)/);

    expect(code, `no resident code on ${page.url()}`).toBeTruthy();
    expect(barangay, `no barangay on ${page.url()}`).toBeTruthy();

    return { code: code![0], barangay: barangay![1]!.trim() };
  }

  test("warns, explains, and honours all three of §43's choices", async ({
    browser,
  }) => {
    await setDetection(browser, true);

    const tenant = await signedInAt(
      browser,
      session.enabledHostname,
      employeeActor,
    );

    try {
      const page = await tenant.newPage();

      /*
        **A registration with no candidates saves as it did before this
        phase.** The capability is on, the surname is this run's own, and
        nothing in the registry resembles it — so the clerk is not interrupted.
      */
      await fillTheForm(page);
      await submitTheForm(page);
      await page.waitForURL(RESIDENT_URL, { timeout: 30_000 });

      const existingUrl = page.url();

      await expect(
        page.getByRole("heading", { name: `Juan ${SURNAME}`, level: 1 }),
      ).toBeVisible();
      await expect(page.getByText(RESIDENT_CODE).first()).toBeVisible();
      // No dialog was in the way of that, which is the claim: matching ran and
      // found nobody.
      await expect(page.getByRole("dialog")).toHaveCount(0);

      const existing = await recordOn(page);

      /*
        **The same person again opens the dialog rather than saving.**
      */
      await fillTheForm(page);
      await submitTheForm(page);

      const dialog = page.getByRole("dialog");

      await expect(
        dialog.getByRole("heading", { name: "Possible duplicate resident" }),
      ).toBeVisible({ timeout: 30_000 });
      // Nothing was written, and the clerk is told so before anything else.
      await expect(dialog).toContainText("Nothing has been saved yet");
      // The address did not move: a dialog is not a navigation, and the record
      // behind it is still the one that was registered first.
      expect(page.url()).toContain(FORM);

      /*
        **The entered details beside the existing record's**, with the barangay
        and §43's readable code — the four fields §43's mock-up draws.
      */
      await expect(dialog).toContainText("What you entered");
      await expect(dialog).toContainText(`Juan ${SURNAME}`);
      await expect(dialog).toContainText(RESIDENT.dateOfBirth);
      await expect(dialog).toContainText(existing.code);
      // The barangay by its name, not by the `Barangay` term beside it: a
      // label matches whatever the value is, including nothing.
      await expect(dialog).toContainText(existing.barangay);

      /*
        **The reasons, in language a clerk can act on rather than a score.**
        The two records agree on the normalized name, the date of birth and the
        barangay, which is three of §42's strong signals.
      */
      await expect(dialog).toContainText("Why this was matched");
      await expect(dialog).toContainText("The name is an exact match");
      await expect(dialog).toContainText("The date of birth is the same");
      await expect(dialog).toContainText("The record is in the same barangay");
      // No number: neither the score nor the threshold reaches the screen,
      // although both travelled on the payload and both are stored against the
      // pair (§46, #95).
      await expect(dialog).not.toContainText("%");

      /*
        **And the copy under the choice is true of what proceeding will do.**
        Both records are this clerk's own barangay's, so the pair really is
        theirs to settle — which is the case #92 records `NOT_DUPLICATE`.
      */
      await expect(dialog).toContainText("records the two as different people");

      /*
        §43's second choice: **Cancel, and every field as it was typed.**
      */
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);

      // Field by field, because this is the criterion that can regress with
      // nothing else looking wrong (§7's story 6).
      await expect(page.locator("#resident-firstName")).toHaveValue(
        RESIDENT.firstName,
      );
      await expect(page.locator("#resident-lastName")).toHaveValue(SURNAME);
      await expect(page.locator("#resident-dateOfBirth")).toHaveValue(
        RESIDENT.dateOfBirth,
      );
      // The two Radix selects hold their choice as the label a person reads.
      await expect(page.locator("#resident-sex")).toContainText(RESIDENT.sex);
      await expect(page.locator("#resident-civilStatus")).toContainText(
        RESIDENT.civilStatus,
      );
      // And still nothing has been written: the form is where it was.
      expect(page.url()).toContain(FORM);

      /*
        §43's first choice: **View existing record.** The clerk's own barangay
        holds it, so the link is offered — and it goes to the record that was
        registered first, which is often the right answer: correct what is
        there rather than file a second one.
      */
      await submitTheForm(page);
      await expect(
        dialog.getByRole("heading", { name: "Possible duplicate resident" }),
      ).toBeVisible({ timeout: 30_000 });
      await dialog.getByRole("link", { name: "View existing record" }).click();
      await page.waitForURL(RESIDENT_URL, { timeout: 30_000 });

      expect(page.url()).toBe(existingUrl);
      await expect(page.getByText(existing.code).first()).toBeVisible();

      /*
        §43's third choice: **This is a different person** — the save completes
        and lands on the new record. Genuine namesakes both get registered
        (ADR-0006), and the clerk arrives where the code they will quote is.
      */
      await fillTheForm(page);
      await submitTheForm(page);
      await expect(
        dialog.getByRole("heading", { name: "Possible duplicate resident" }),
      ).toBeVisible({ timeout: 30_000 });
      await dialog
        .getByRole("button", { name: "This is a different person" })
        .click();
      await page.waitForURL(RESIDENT_URL, { timeout: 30_000 });

      // A *different* record: the second registration was written rather than
      // the browser being sent back to the first one.
      expect(page.url()).not.toBe(existingUrl);
      await expect(
        page.getByRole("heading", { name: `Juan ${SURNAME}`, level: 1 }),
      ).toBeVisible();

      expect((await recordOn(page)).code).not.toBe(existing.code);
    } finally {
      await tenant.close();
    }
  });

  /**
   * §33's other half: **with `duplicate_detection` off the form behaves
   * exactly as it did before this phase** (ADR-0013, CODING_STANDARDS 1.5).
   *
   * The same person the test above registered twice, submitted a third time
   * into a municipality that no longer has the capability: no matching runs,
   * no dialog is drawn, and the registration saves. A capability a tenant has
   * not enabled costs them nothing and warns them about nothing.
   */
  test("saves a near-duplicate with no dialog when the capability is off", async ({
    browser,
  }) => {
    await setDetection(browser, false);

    const tenant = await signedInAt(
      browser,
      session.enabledHostname,
      employeeActor,
    );

    try {
      const page = await tenant.newPage();

      await fillTheForm(page);
      await submitTheForm(page);
      await page.waitForURL(RESIDENT_URL, { timeout: 30_000 });

      await expect(
        page.getByRole("heading", { name: `Juan ${SURNAME}`, level: 1 }),
      ).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    } finally {
      await tenant.close();
    }
  });
});
