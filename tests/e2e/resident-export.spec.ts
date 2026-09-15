import type { Browser, BrowserContext, Page } from "@playwright/test";

import { RESIDENT_REGISTRY_FLAG } from "../../src/modules/residents/capability";
import { CSV_BOM } from "../../src/modules/reports/csv";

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
 * Ticket #128 in a browser (PRD §50, §50.1, §52, §54, §21.3, §33): a staff
 * member narrows the registry on screen, presses *Export CSV*, and the file
 * that lands on their machine holds exactly the residents the screen said it
 * would.
 *
 * ## The claim only a browser can make
 *
 * `tests/integration/resident-export.test.ts` proves the route: same predicate
 * as the list, same order, same lifecycle, the columns §21.3 allows, RFC 4180
 * through and through. `tests/unit/resident-list-page.test.tsx` proves the
 * control carries the reader's address. Neither proves the thing a person
 * actually does, which is the only reason this file exists:
 *
 * - the control is **reachable** — rendered, visible, and an anchor a browser
 *   can follow rather than one that needs JavaScript nobody wrote;
 * - `Content-Disposition: attachment` makes the navigation a **download**
 *   rather than a few thousand comma-separated lines painted into a tab, which
 *   is a property of a user agent and cannot be asserted from a `Response`;
 * - and the **number of rows in the downloaded file is the number on screen**,
 *   with the filter applied, end to end over HTTP — the acceptance criterion in
 *   its own words.
 *
 * The third is the one worth the minutes. On screen the reader sees "Showing
 * 1–20 of 137 residents" and downloads a file: if those two numbers can
 * disagree, every use of this feature is wrong and nothing else in the suite
 * would notice, because the window is exactly where the file and the page
 * deliberately differ.
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so this file
 * skips there — and **a skipped run proves nothing**, which is why
 * `docs/runbooks/e2e.md` says to read the summary rather than the exit code.
 * To run it against the Clerk development instance:
 *
 * 1. The ordinary fixture user of `E2E_CLERK_USER_EMAIL`: a `super_admin`
 *    (§21.1, Clerk public metadata `micsPlatformRole`) **and an
 *    `org:municipal_admin`** of `E2E_ENABLED_TENANT_HOSTNAME`'s municipality.
 *    The platform role switches `resident_registry` on through §36's
 *    administration API — it defaults off for every municipality
 *    (CODING_STANDARDS 5.2) — and the organization role is what holds §21.3's
 *    `org:report:export`. A barangay role does **not** hold it, which is the
 *    matrix rather than a choice made here, so the export cannot be driven as
 *    the registrar below.
 * 2. **The barangay account the runbook already describes**, named by
 *    `E2E_BARANGAY_CLERK_USER_EMAIL` and mirrored with a `barangay_id` (§16.2,
 *    §22.1) — no extra account. It is not the exporter: it is who
 *    `seedRegistryFixture` registers *as*, because registration is a barangay's
 *    own act and a municipality-wide administrator is refused by design.
 * 3. That municipality seeded (`pnpm db:seed`) and attached to its Clerk
 *    organization — the seed leaves `clerk_org_id` null and §20 refuses a
 *    tenant that has none — with **three active barangays**, which is what the
 *    seed creates and what the registry fixture posts its one account between.
 * 4. `E2E_CLERK_USER_EMAIL`, `E2E_ENABLED_TENANT_HOSTNAME`,
 *    `E2E_DISABLED_TENANT_HOSTNAME` and `E2E_BARANGAY_CLERK_USER_EMAIL` in
 *    `.env`, and the Clerk CLI authenticated on the machine (`clerk whoami`).
 * 5. **A webhook relay beside the run**, as every authenticated spec needs:
 *    `pnpm webhooks`, or `pnpm webhooks:fanout` in the main checkout when
 *    worktrees exist. The mirror's only writer is unreachable from Clerk
 *    otherwise, so a membership change made during the run is lost silently and
 *    the *next* run reads a stale row.
 *
 * ## Why it seeds a register of its own
 *
 * `pnpm db:seed` writes municipalities and barangays and **no residents**, so
 * a filtered export on a fresh worktree would be a file with a header and
 * nothing under it — and "the row count matches the total" would be `0 === 0`,
 * which is true of a broken export as well as a working one. So this file
 * builds the register it asserts on, through `./fixtures/registry.ts` — the
 * same fixture `dashboard.spec.ts` uses, for the same reason — and takes it
 * back out afterwards. The fixture guarantees residents on both sides of both
 * of §40's boundaries, so the senior-citizen filter below narrows to a set that
 * is neither empty nor the whole register.
 *
 * **Run it on its own**: `pnpm test:e2e tests/e2e/resident-export.spec.ts`. The
 * fixture posts the barangay account between barangays while it seeds, and
 * `fullyParallel` would let another spec file see that mid-flight — the same
 * warning `dashboard.spec.ts` carries.
 */

const CAPABILITY = RESIDENT_REGISTRY_FLAG;

const REGISTRY = "/residents";

/** §52's filter this journey narrows by, in the address and on the control. */
const FILTER = "?ageGroup=SENIOR";

const EXPORT_CONTROL = "Export CSV";

const config = clerkSessionConfig(process.env);
const registrar = registryRegistrar(process.env);

/**
 * The figure the screen states, out of `ResidentPagination`'s own sentence.
 *
 * Read from the page rather than computed from the fixture, deliberately: the
 * criterion is that the *file* agrees with what the *reader was told*, and a
 * test that compared both to a number it had worked out itself would prove
 * only that its own arithmetic is consistent.
 *
 * `role="status"` is the element's own, and the three sentences it can hold all
 * carry the total — "Showing 1–20 of 137 residents", "No residents on this
 * page, of 137" and "No residents" — so the pattern is anchored on `of` and the
 * empty registry is handled by its absence.
 */
async function totalOnScreen(page: Page): Promise<number> {
  const status = page.getByRole("status");

  await expect(status).toBeVisible();

  const sentence = await status.innerText();

  if (/^No residents$/.test(sentence.trim())) {
    return 0;
  }

  const match = /of (\d[\d,]*)/.exec(sentence);

  expect(match, `the registry did not state a total: ${JSON.stringify(sentence)}`).not.toBeNull();

  return Number(match![1]!.replaceAll(",", ""));
}

/**
 * Records in a downloaded CSV, counted the way a spreadsheet counts them.
 *
 * Quote-aware, and that is not incidental: a resident whose name carries a
 * newline is one record spanning two lines, and a count of lines would report
 * the file as holding more residents than it does — which is precisely the
 * shearing `csvRecord` exists to prevent, and a counter that ignored quoting
 * would let the file lie in the same way the test is meant to catch.
 */
function recordsIn(document: string): number {
  const body = document.startsWith(CSV_BOM) ? document.slice(CSV_BOM.length) : document;
  let records = 0;
  let quoted = false;
  let started = false;

  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]!;

    if (character === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }

    if (!quoted && body.startsWith("\r\n", index)) {
      records += 1;
      started = false;
      index += 1;
      continue;
    }

    started = true;
  }

  // A file with no trailing separator would leave a record unclosed; ours
  // always writes one, and counting the remainder keeps this honest either way.
  return started ? records + 1 : records;
}

test.describe("exporting the registry as filtered", () => {
  test.skip(
    config === null || registrar === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL, " +
      "E2E_ENABLED_TENANT_HOSTNAME, E2E_DISABLED_TENANT_HOSTNAME and " +
      "E2E_BARANGAY_CLERK_USER_EMAIL (see the header of this file). The " +
      "nightly workflow holds no credential.",
  );

  /**
   * Serial, for `dashboard.spec.ts`'s reason: every test here switches the
   * tenant's capability on and off again, and `fullyParallel` would let one
   * test's cleanup turn the flag off while another is reading the surface
   * behind it. The tenant is one row; the tests queue for it.
   */
  test.describe.configure({ timeout: 180_000, mode: "serial" });

  /** Narrowed for the tests below; `test.skip` above is what makes it safe. */
  const session = config!;

  let registry: RegistryFixture;

  test.beforeAll(async ({ browser }) => {
    // Its own timeout: `describe.configure` sets the *tests*' and a hook keeps
    // Playwright's default thirty seconds, which three sign-ins and eight
    // writes do not fit in.
    test.setTimeout(300_000);

    registry = await seedRegistryFixture(browser, session, registrar!);
  });

  test.afterAll(async () => {
    test.setTimeout(60_000);

    if (registry !== undefined) {
      await removeRegistryFixture(registry);
    }
  });

  /**
   * Switches the registry on for the municipality under test, hands the body a
   * signed-in tenant context, and switches it off again — always, because it
   * defaults off for every municipality (CODING_STANDARDS 5.2) and a run that
   * walked away leaving it on would have changed the environment it was only
   * supposed to observe.
   */
  async function onTheRegistry(
    browser: Browser,
    body: (tenant: BrowserContext) => Promise<void>,
    reader: string = session.actor,
  ): Promise<void> {
    const platform = await signedInAtPlatform(browser, session.actor);

    try {
      const municipalityId = await municipalityIdFor(platform, session.enabledHostname);

      await writeMunicipalityFlag(platform, {
        key: CAPABILITY,
        municipalityId,
        environment: session.environment,
        enabled: true,
      });

      const tenant = await signedInAt(browser, session.enabledHostname, reader);

      try {
        await body(tenant);
      } finally {
        await tenant.close();

        await writeMunicipalityFlag(platform, {
          key: CAPABILITY,
          municipalityId,
          environment: session.environment,
          enabled: false,
        });
      }
    } finally {
      await platform.close();
    }
  }

  test("downloads a file whose row count is the total the screen stated", async ({ browser }) => {
    await onTheRegistry(browser, async (tenant) => {
      const page = await tenant.newPage();

      await page.goto(`${REGISTRY}${FILTER}`);

      const total = await totalOnScreen(page);

      // The fixture put residents on both sides of §40's senior boundary, so a
      // filtered total of zero means the register this run built is not there —
      // and every assertion below would be vacuously true.
      expect(
        total,
        "the filtered registry is empty, so the row count would prove nothing",
      ).toBeGreaterThan(0);

      const control = page.getByRole("link", { name: EXPORT_CONTROL });

      await expect(control).toBeVisible();

      // The download itself, which is what no other seam can observe: the
      // navigation becomes a saved file because of the `Content-Disposition`
      // header, and a browser is the only thing that can be asked whether it
      // did.
      const [download] = await Promise.all([page.waitForEvent("download"), control.click()]);

      const stream = await download.createReadStream();
      const chunks: Buffer[] = [];

      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }

      const bytes = Buffer.concat(chunks);
      const document = bytes.toString("utf8");

      // The header row, and then one record per resident the screen counted.
      expect(recordsIn(document) - 1).toBe(total);

      // §54's three bytes, on the file as it landed on disk: without them Excel
      // on Windows reads a Philippine register in its legacy code page.
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);

      // And §54's name, which is what makes two exports of the same registry
      // distinguishable a month later.
      expect(download.suggestedFilename()).toMatch(/-residents-\d{4}-\d{2}-\d{2}\.csv$/);

      await page.close();
    });
  });

  test("offers no export control to a barangay employee (§21.3, §63)", async ({ browser }) => {
    await onTheRegistry(
      browser,
      async (tenant) => {
        const page = await tenant.newPage();

        await page.goto(REGISTRY);

        // They read the registry — §21.3 grants them `org:resident:read` — and
        // are offered no way to take it out of the platform, because the matrix
        // does not grant them `org:report:export`. Absent rather than disabled.
        await expect(page.getByRole("status")).toBeVisible();
        await expect(page.getByRole("link", { name: EXPORT_CONTROL })).toHaveCount(0);

        await page.close();
      },
      registrar!,
    );
  });
});
