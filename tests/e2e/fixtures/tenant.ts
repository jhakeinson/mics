import { test as base } from "@playwright/test";

import { platformHostname, tenantBaseUrl } from "./base-url";

/**
 * The browser seam's tenant fixture.
 *
 * A MICS journey is only meaningful on a hostname, because the hostname *is*
 * the tenant (CODING_STANDARDS 1.1). So the origin under test is an option a
 * test declares, not a URL it types:
 *
 * ```ts
 * test.use({ tenantHostname: "bacolod.mics.example.com" });
 * ```
 *
 * `baseURL` is derived from it, which is why every test navigates with a bare
 * path and none of them mentions an origin. From Phase 2 onward an isolation
 * test is the same journey with that one line changed — the whole reason this
 * exists while there is still only one hostname to point it at.
 */
export type TenantOptions = {
  /** The hostname to browse as. Defaults to the platform's own (PRD §8.1). */
  tenantHostname: string;
};

export const test = base.extend<TenantOptions>({
  // Read from the environment rather than hard-coded, so a run against a
  // deployed environment needs no code change — only PLATFORM_HOSTNAMES.
  tenantHostname: [platformHostname(process.env), { option: true }],

  baseURL: async ({ tenantHostname }, use) => {
    await use(tenantBaseUrl(tenantHostname));
  },
});

export { expect } from "@playwright/test";
