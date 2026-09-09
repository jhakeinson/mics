import { DEMO_MUNICIPALITIES } from "../../src/db/seed";
import { withPlatformPort } from "./fixtures/base-url";
import { expect, test } from "./fixtures/tenant";

/**
 * The hostname decides the tenant, in a browser (PRD §13, §10).
 *
 * This is the assertion no unit or integration test can make: that two origins
 * of the same running application serve two different municipalities, and that
 * a third origin naming no tenant serves a page that names none of them.
 *
 * The hostnames come from the seed rather than being typed here, so a test
 * cannot drift from the rows it browses. The port is the run's own — the seed
 * stores hostnames portless, as `normalizeHostname` returns them.
 */
const [SAN_ROQUE, EXAMPLE_CITY] = DEMO_MUNICIPALITIES;

const SEEDED = [SAN_ROQUE, EXAMPLE_CITY].map((demo) => ({
  hostname: withPlatformPort(demo.domain.hostname, process.env),
  name: demo.municipality.name,
}));

/** Every seeded municipality's name, so a page can be held to naming none. */
const ALL_NAMES = DEMO_MUNICIPALITIES.map((demo) => demo.municipality.name);

/** A `.localhost` subdomain no domain row claims. */
const UNKNOWN_HOSTNAME = withPlatformPort("nowhere.localhost", process.env);

for (const tenant of SEEDED) {
  test.describe(`${tenant.hostname}`, () => {
    test.use({ tenantHostname: tenant.hostname });

    test("serves its own municipality and no other", async ({ page, tenantHostname }) => {
      await page.goto("/");

      expect(new URL(page.url()).host).toBe(tenantHostname);
      await expect(page.getByRole("heading", { name: tenant.name, level: 1 })).toBeVisible();

      // The isolation half: the other tenant's name appears nowhere. A page
      // that named both would mean the hostname had not decided anything.
      for (const other of ALL_NAMES.filter((name) => name !== tenant.name)) {
        await expect(page.getByText(other)).toHaveCount(0);
      }
    });
  });
}

test.describe(UNKNOWN_HOSTNAME, () => {
  test.use({ tenantHostname: UNKNOWN_HOSTNAME });

  test("shows a neutral 404 that names no municipality", async ({ page }) => {
    const response = await page.goto("/");

    // A real 404, not a soft one: the check runs before the response streams,
    // so the status is still the resolver's to decide.
    expect(response?.status()).toBe(404);

    // `FailureState`'s title, which `CardTitle` renders as a styled element
    // rather than a heading, so it is matched by its text.
    await expect(page.getByText(/couldn't find that page/i)).toBeVisible();

    // Nothing on the page says whether any tenant exists, which municipality
    // was asked for, or that the hostname is the reason
    // (CODING_STANDARDS 7.2, PRD §15, §79).
    //
    // No municipality's name anywhere in the document, including the RSC
    // payload — a name streamed into it would be a disclosure even unpainted.
    const document = (await page.textContent("body")) ?? "";

    for (const name of ALL_NAMES) {
      expect(document).not.toContain(name);
    }

    // And the words that would give the reason away are checked against what
    // is actually shown, because the dev-mode RSC payload carries framework
    // and Clerk properties that happen to use them.
    const shown = await page.locator("main").innerText();

    expect(shown).not.toMatch(/hostname|municipality|tenant|domain|404/i);
  });
});
