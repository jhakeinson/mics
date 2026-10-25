import { config as loadEnvFile } from "dotenv";
import { defineConfig, devices } from "@playwright/test";

import { DEMO_CUSTOM_DOMAIN } from "./src/db/seed";
import { platformHostname, tenantBaseUrl } from "./tests/e2e/fixtures/base-url";

/**
 * The third test seam: a browser driving the real application.
 *
 * Nothing in Phase 1 needs a browser to be proven correct. The harness exists
 * now because Phase 3's no-flash-of-the-platform-theme requirement (§64.1) is
 * the first assertion only a browser can make, and because tenant-scoped
 * browsing has to be expressible from the outset — see
 * `tests/e2e/fixtures/tenant.ts`.
 *
 * This suite does not gate pull requests. It runs on a schedule and on the
 * default branch (`.github/workflows/e2e.yml`) so pull-request feedback stays
 * as fast as `.github/workflows/ci.yml` makes it.
 */

/*
 * The same files Next itself reads, and deliberately not `.env.test`: the
 * server under test is `next dev` or `next start`, which never load it, so
 * reading it here would let the base URL and the application's own
 * PLATFORM_HOSTNAMES disagree. CI has neither file and supplies the
 * environment directly.
 *
 * Read here rather than through `serverEnv()` (CODING_STANDARDS 3.1) because
 * the harness needs one variable and the schema demands a whole deployment's
 * worth — including the database credentials these two pages never touch.
 */
loadEnvFile({ path: ".env", quiet: true });
loadEnvFile({ path: ".env.local", override: true, quiet: true });

const isCI = !!process.env.CI;
const baseURL = tenantBaseUrl(platformHostname(process.env));
/** The port `baseURL` names, so the server Playwright starts is the one it polls. */
const port = new URL(baseURL).port || "3000";

export default defineConfig({
  testDir: "./tests/e2e",
  // The fixtures directory is imported, not collected; only `*.spec.ts` runs.
  testMatch: "**/*.spec.ts",

  fullyParallel: true,
  // A committed `.only` would silently shrink the nightly run to one test.
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  workers: isCI ? 1 : undefined,

  // `open: "never"`: the workflow uploads the report as an artifact, and a
  // reporter trying to open a browser on a runner just hangs.
  reporter: isCI
    ? [["list"], ["html", { open: "never" }]]
    : [["list"], ["html", { open: "on-failure" }]],

  use: {
    baseURL,
    // Every failure is postmortem — nobody is watching the nightly run — so
    // the evidence is kept on failure rather than only on a retry.
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },

  // One engine. A second is worth its minutes when a test needs it; the
  // colour assertions here are about the token contract, not about engine
  // differences.
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          /*
            The seeded custom domain, resolved to this machine by Chromium
            itself (#142). A tenant's own domain cannot be a `.localhost` name —
            `resolveHostname` would classify it as a platform subdomain — so it
            lives under RFC 2606's `.test`, which nothing on the internet
            resolves, and this rule is the only reason it reaches anything.

            A launch argument rather than an `/etc/hosts` entry, so the run
            needs no root and no machine setup, here or on the nightly runner.
            It maps the *host* only: the port is the run's own, carried on the
            URL by `withPlatformPort`, so every worktree's server is reached on
            its own port. Not in `PLATFORM_HOSTNAMES`, and it must never be —
            that list is the hostnames that are the platform rather than a
            tenant, and the custom domain would then resolve no tenant at all.

            `docs/runbooks/e2e.md` says how to browse it by hand.
          */
          args: [`--host-resolver-rules=MAP ${DEMO_CUSTOM_DOMAIN.hostname} 127.0.0.1`],
        },
      },
    },
  ],

  webServer: {
    // In CI the workflow builds first and this serves that output: the
    // production render is what the token emission (§64.1) has to hold for,
    // and what a user actually gets. Locally `next dev` skips a build per run.
    command: isCI ? `pnpm start --port ${port}` : `pnpm dev --port ${port}`,
    url: baseURL,
    reuseExistingServer: !isCI,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
