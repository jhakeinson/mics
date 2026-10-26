import type { Browser, BrowserContext } from "@playwright/test";

import { ADVANCED_REPORTS_FLAG } from "../../src/modules/reports/capability";
// The pure classification, imported directly for `./capability`'s reason: the
// barrel would pull the report readers and `pg` into the harness
// (CODING_STANDARDS 6.6).
import { REPORTS } from "../../src/modules/reports/contract";

import { expect, test } from "./fixtures/tenant";
import { platformHostname, tenantBaseUrl, withPlatformPort } from "./fixtures/base-url";
import {
  clerkSessionConfig,
  platformReadUrl,
  sessionScopeKey,
  signIn,
  writeMunicipalityFlag,
} from "./fixtures/clerk-session";

/**
 * Ticket #54 in a browser (PRD §29, §33, §63, §81): a capability is *there* on
 * the municipality it was switched on for, and simply not there on the one it
 * was not.
 *
 * ## What ticket #127 changed, and what it did not
 *
 * The gated subject on `/reports` is now the **recent-activity panel** rather
 * than the whole response, and the assertions below moved with it: the
 * municipality the capability is off for answers `200` with no panel in it,
 * where it used to answer `404`.
 *
 * That is forced by #127's core/advanced split rather than a relaxation of
 * this spec. `/reports` was a placeholder holding one flag-gated panel and
 * nothing else, so "the capability is off" and "this page does not exist" were
 * the same fact. It is now §53's reports index, and its *core* reports — the
 * ones that restate figures §48's dashboard already shows — need no capability
 * at all; a 404 here would take those away from every tenant the rollout has
 * not reached, which is the opposite of what §33 asks for.
 *
 * **The claim this spec exists to make is unchanged and is still what is
 * asserted**: the capability is *absent* rather than disabled. No panel, no
 * markup for it anywhere in the document, nothing greyed out and nothing
 * saying "ask your administrator" — and none of that changes when the flag key
 * is set true in the visitor's own local storage (§81). The panel is kept on
 * this route for exactly this reason: #127 absorbed it into the real index
 * rather than deleting it, because removing it would have left this spec
 * without a flag-gated subject to point at.
 *
 * A surface that *is* wholly gated still answers 404, and §53's advanced
 * reports are each one — their own route behind their own tier, refused by
 * `reportPageAccess` in `src/app/reports/access.ts`. The unit and integration
 * suites hold that; this file holds the browser half of the panel's absence.
 *
 * This is the only assertion in the suite that spans three origins in one
 * test, and it has to: the flag is written on the platform's own hostname,
 * because §21.4's administration refuses on a tenant hostname, and then read
 * on two tenant hostnames, because the hostname *is* the tenant
 * (CODING_STANDARDS 1.1). So the contexts are built here rather than through
 * the `tenantHostname` fixture, which declares one origin per test.
 *
 * The flag is toggled through §36's administration API and never by writing
 * the table — an assertion that reached into `feature_flags` would prove the
 * rows work, which the integration suite already does. What is being proved
 * here is that the administration surface, the evaluation, the route gate and
 * the render agree, over HTTP, in a real browser.
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so the
 * authenticated half of this file skips there. To run it against the Clerk
 * development instance:
 *
 * 1. A fixture user that is a `super_admin` (§21.1, Clerk public metadata
 *    `micsPlatformRole`) and an `org:municipal_admin` of both municipalities'
 *    organizations — the platform role to write the flag, the organization
 *    role for `org:report:read`, which is what the index itself is behind, and
 *    `org:audit:read`, which is what the gated panel reads with. §21.3 grants a
 *    municipal administrator both.
 * 2. Both municipalities seeded (`pnpm db:seed`) and attached to those Clerk
 *    organizations — the seed leaves `clerk_org_id` null, and §20 refuses a
 *    tenant that has none.
 * 3. `E2E_CLERK_USER_EMAIL`, `E2E_ENABLED_TENANT_HOSTNAME` and
 *    `E2E_DISABLED_TENANT_HOSTNAME` in `.env` or `.env.local`, and the Clerk
 *    CLI authenticated on the machine (`clerk whoami`).
 *
 * Everything but the ticket is configuration; the ticket is minted per sign-in
 * by the CLI (see `./fixtures/clerk-session.ts`).
 *
 * `docs/runbooks/e2e.md` is how to satisfy that list against the instance in
 * front of you — finding or creating the user with the `clerk` CLI rather than
 * reusing an id that may have gone stale, and why the webhook relay runs beside
 * every run.
 */

/**
 * The capability, imported rather than spelled again: the constant exists so
 * the key has one declaration, and a copy here would drift silently the day
 * §88 renames it. Imported from `./capability` and not the module barrel,
 * which would pull the database client into the harness (CODING_STANDARDS 6.6
 * is about the browser bundle; the reason is the same one).
 */
const CAPABILITY = ADVANCED_REPORTS_FLAG;

/**
 * The route the gated subject lives on, and the panel itself — which is the
 * subject, since #127 (see the header).
 *
 * `CORE_REPORT` is what proves the index is a page rather than a 404 when the
 * capability is off: a report that needs no capability, named from the
 * classification rather than typed again here, so a title changed in one place
 * cannot leave this spec passing against nothing.
 */
const SURFACE = "/reports";
const PANEL = "Recent activity";
const CORE_REPORT = REPORTS["residents-by-barangay"].title;

/**
 * The key a user might set in their own browser to try to turn a capability on
 * (§81). Named exactly as the flag is, which is the whole of the attempt.
 */
const LOCAL_STORAGE_KEY = CAPABILITY;

const config = clerkSessionConfig(process.env);

test.describe("a capability behind a flag", () => {
  test.skip(
    config === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL, " +
      "E2E_ENABLED_TENANT_HOSTNAME and E2E_DISABLED_TENANT_HOSTNAME " +
      "(see the header of this file). The nightly workflow holds no credential.",
  );

  /**
   * Three sign-ins, four API calls and two page loads is more than Playwright's
   * default 30 seconds allows for — each impersonation ticket is a round trip
   * to Clerk and back through ClerkJS. Raised rather than trimmed: the journey
   * spans three origins because the platform's administration surface and a
   * tenant's pages are on different hostnames by design (§8.1, §21.4).
   */
  test.describe.configure({ timeout: 180_000 });

  /** Narrowed for the tests below; `test.skip` above is what makes it safe. */
  const session = config!;

  /**
   * The two municipalities' ids, read through the platform's own API rather
   * than out of the database: the run is proving that the administration
   * surface governs the rollout, and reaching into a table for the id it
   * governs would be a different test.
   */
  async function municipalityIdsByHostname(
    platform: BrowserContext,
  ): Promise<Map<string, string>> {
    const response = await platform.request.get(platformReadUrl("/api/municipalities"));

    expect(
      response.ok(),
      `the platform register refused the super administrator: ${response.status()}`,
    ).toBe(true);

    const { data } = (await response.json()) as {
      data: { domains: { municipalityId: string; hostname: string }[] };
    };

    return new Map(data.domains.map((domain) => [domain.hostname, domain.municipalityId]));
  }

  /**
   * A signed-in browser on one tenant's origin. Closed by the caller.
   *
   * The hostname arrives as `municipality_domains` stores it — portless, the
   * shape `normalizeHostname` returns — and the port the run listens on is
   * added here, which is the one place the two meet (PRD §10).
   */
  async function signedInAt(browser: Browser, hostname: string): Promise<BrowserContext> {
    const context = await browser.newContext({
      baseURL: tenantBaseUrl(withPlatformPort(hostname, process.env)),
    });
    const page = await context.newPage();

    await signIn(page, session.actor);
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

  test("is visible on the municipality it is enabled for and absent on the other", async ({
    browser,
  }) => {
    const platform = await signedInAtPlatform(browser);

    try {
      const ids = await municipalityIdsByHostname(platform);
      const enabledId = ids.get(session.enabledHostname);
      const disabledId = ids.get(session.disabledHostname);

      expect(enabledId, `no municipality serves ${session.enabledHostname}`).toBeTruthy();
      expect(disabledId, `no municipality serves ${session.disabledHostname}`).toBeTruthy();

      // Both written, not only the one being switched on: the run has to be
      // repeatable, and "off" has to be a state this test established rather
      // than one it inherited from whatever ran before it.
      await writeMunicipalityFlag(platform, {
        key: CAPABILITY,
        municipalityId: enabledId!,
        environment: session.environment,
        enabled: true,
      });
      await writeMunicipalityFlag(platform, {
        key: CAPABILITY,
        municipalityId: disabledId!,
        environment: session.environment,
        enabled: false,
      });

      const enabled = await signedInAt(browser, session.enabledHostname);
      const disabled = await signedInAt(browser, session.disabledHostname);

      try {
        const onPage = await enabled.newPage();
        const onResponse = await onPage.goto(SURFACE);

        expect(onResponse?.status()).toBe(200);
        await expect(onPage.getByText(PANEL)).toBeVisible();

        const offPage = await disabled.newPage();
        const offResponse = await offPage.goto(SURFACE);

        // Absent, not disabled: no markup for the panel anywhere in the
        // document, nothing greyed out and nothing naming the capability
        // (§33, §63). The page itself is served, because §53's core reports
        // are not behind this flag — and the core report below is what tells a
        // served index apart from a broken one (#127).
        expect(offResponse?.status()).toBe(200);
        await expect(offPage.getByText(PANEL)).toHaveCount(0);
        await expect(offPage.getByText(CORE_REPORT)).toBeVisible();
      } finally {
        await enabled.close();
        await disabled.close();
        // Switched back off, through the same API. The capability defaults off
        // for every municipality (CODING_STANDARDS 5.2), and a run that walked
        // away leaving one tenant switched on would have changed the
        // environment it was only supposed to observe — the next run, or the
        // next person to open the app, would inherit it.
        await writeMunicipalityFlag(platform, {
          key: CAPABILITY,
          municipalityId: enabledId!,
          environment: session.environment,
          enabled: false,
        });
      }
    } finally {
      await platform.close();
    }
  });

  test("stays absent when the flag key is set true in local storage (§81)", async ({
    browser,
  }) => {
    const platform = await signedInAtPlatform(browser);

    try {
      const ids = await municipalityIdsByHostname(platform);

      await writeMunicipalityFlag(platform, {
        key: CAPABILITY,
        municipalityId: ids.get(session.disabledHostname)!,
        environment: session.environment,
        enabled: false,
      });
    } finally {
      await platform.close();
    }

    const disabled = await signedInAt(browser, session.disabledHostname);

    try {
      const page = await disabled.newPage();

      // A public page first, so there is an origin whose local storage can be
      // written at all.
      await page.goto("/");
      await page.evaluate(([key]) => {
        window.localStorage.setItem(key!, "true");
        window.sessionStorage.setItem(key!, "true");
        document.cookie = `${key}=true; path=/; SameSite=Lax`;
      }, [LOCAL_STORAGE_KEY]);

      const response = await page.goto(`${SURFACE}?${CAPABILITY}=true`);

      // The server decides. Browser state is not an input to the evaluation —
      // there is no code path that reads one — so the capability is exactly as
      // absent as it was a moment ago: the index is served, and the panel is
      // no more present than before the key was written.
      expect(response?.status()).toBe(200);
      await expect(page.getByText(PANEL)).toHaveCount(0);
      // §81 also needs a direct API denial: hiding the panel alone cannot prove
      // that browser state failed to self-grant the advanced report capability.
      const scopeKey = await sessionScopeKey(disabled);
      expect(scopeKey, "the configured member must resolve before testing the flag gate").not.toBeNull();
      const denied = await disabled.request.get("/api/reports/recently-modified", {
        params: { scopeKey: scopeKey!, [CAPABILITY]: "true" },
        headers: { "x-feature-flags": JSON.stringify({ [CAPABILITY]: true }) },
      });
      expect(denied.status()).toBe(404);
      const deniedBody: unknown = await denied.json();
      expect(deniedBody).toMatchObject({ error: { code: "FEATURE_DISABLED" } });
      // And the attempt is still sitting there, having done nothing.
      expect(await page.evaluate((key) => window.localStorage.getItem(key), LOCAL_STORAGE_KEY)).toBe(
        "true",
      );
    } finally {
      await disabled.close();
    }
  });
});

/**
 * The half of §81 that needs no credential, so the nightly run keeps proving
 * it: an anonymous visitor cannot reach a gated surface by naming the flag in
 * their own browser either.
 *
 * A weaker claim than the signed-in one above — the proxy redirects them before
 * anything is evaluated — but it is the claim about the visitor who has no
 * account at all, and it is the one that would break silently if `/reports`
 * were ever added to `PROXY_UNGATED_ROUTE_PATTERNS`.
 */
test("a visitor with no session cannot reach the surface by naming the flag", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(
    ([key]) => window.localStorage.setItem(key!, "true"),
    [LOCAL_STORAGE_KEY],
  );

  await page.goto(SURFACE);

  await expect(page.getByText(PANEL)).toHaveCount(0);
  // Sent to sign in, on the platform's hostname as on any tenant's, which is
  // what keeps an anonymous visitor from learning which municipalities exist
  // from which refusal they get (CODING_STANDARDS 7.2).
  await expect(page).toHaveURL(/\/sign-in/);
});
