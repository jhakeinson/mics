import { describe, expect, it } from "vitest";

import { RESERVED_SLUGS, type HostnameConfig } from "@/lib/tenant/hostname";
import { resolveHostnameClaim } from "@/modules/domains/claimability";

/**
 * Ticket #137 (PRD §8.3, §12, §87): which hostnames a municipality may claim.
 *
 * The pure seam, driven without a database or an environment — every rule §12
 * lists except "already registered", which needs the table and is
 * `UNIQUE(hostname)`'s answer (asserted at the route seam in
 * `tests/integration/domain-registration.test.ts`).
 *
 * Every refusal case is here as well as the approvals: an approval-only test
 * proves nothing about a rule whose job is to say no (CODING_STANDARDS 8.2).
 */

const CONFIG: HostnameConfig = {
  platformHostnames: ["mics.gov.ph", "localhost:3000"],
  rootDomain: "mics.gov.ph",
};

describe("a hostname a municipality may claim", () => {
  it("accepts its own government domain as a custom domain", () => {
    expect(resolveHostnameClaim("sanroque.gov.ph", CONFIG)).toEqual({
      kind: "CLAIMABLE",
      hostname: "sanroque.gov.ph",
      domainType: "CUSTOM_DOMAIN",
    });
  });

  it("accepts a name under its own government domain", () => {
    expect(resolveHostnameClaim("portal.sanroque.gov.ph", CONFIG)).toEqual({
      kind: "CLAIMABLE",
      hostname: "portal.sanroque.gov.ph",
      domainType: "CUSTOM_DOMAIN",
    });
  });

  /**
   * #137's second decision: a hostname under the platform's root domain is
   * accepted rather than refused, as the municipality self-serving a
   * subdomain — which the registration then writes verified and serving,
   * because the platform owns that zone.
   */
  it("accepts a subdomain of the platform's own root domain, as a platform subdomain", () => {
    expect(resolveHostnameClaim("sanroque.mics.gov.ph", CONFIG)).toEqual({
      kind: "CLAIMABLE",
      hostname: "sanroque.mics.gov.ph",
      domainType: "PLATFORM_SUBDOMAIN",
    });
  });

  it("normalizes what it accepts, so the row and the lookup cannot spell it differently", () => {
    expect(resolveHostnameClaim("  SanRoque.Gov.PH:8443  ", CONFIG)).toEqual({
      kind: "CLAIMABLE",
      hostname: "sanroque.gov.ph",
      domainType: "CUSTOM_DOMAIN",
    });
  });

  it("drops the trailing dot of a fully qualified name", () => {
    expect(resolveHostnameClaim("sanroque.gov.ph.", CONFIG)).toMatchObject({
      hostname: "sanroque.gov.ph",
    });
  });
});

describe("a hostname it may not", () => {
  it.each([
    ["an empty string", ""],
    ["nothing at all", null],
    ["a scheme", "https://sanroque.gov.ph"],
    ["a space", "san roque.gov.ph"],
    ["a bare port", ":3000"],
    ["a host header carrying a scheme", "http://sanroque.gov.ph"],
  ])("refuses %s as malformed", (_case, raw) => {
    expect(resolveHostnameClaim(raw, CONFIG)).toEqual({
      kind: "REFUSED",
      reason: "MALFORMED_HOSTNAME",
    });
  });

  /**
   * Its own reason rather than `MALFORMED_HOSTNAME`, which is where the
   * pattern would otherwise put it: §12 lists the wildcard separately, and an
   * operator reading story 16's log needs "somebody asked for a whole zone"
   * told apart from "somebody made a typo".
   */
  it.each([
    ["a leading wildcard", "*.gov.ph"],
    ["a wildcard under the root domain", "*.mics.gov.ph"],
    ["a bare wildcard", "*"],
    ["a wildcard in the middle", "portal.*.gov.ph"],
  ])("refuses %s as a wildcard, not as a typo", (_case, raw) => {
    expect(resolveHostnameClaim(raw, CONFIG)).toEqual({
      kind: "REFUSED",
      reason: "WILDCARD_HOSTNAME",
    });
  });

  it.each(CONFIG.platformHostnames)("refuses the platform's own hostname %s", (hostname) => {
    expect(resolveHostnameClaim(hostname, CONFIG)).toEqual({
      kind: "REFUSED",
      reason: "PLATFORM_HOSTNAME",
    });
  });

  /**
   * Enumerated from the exported list rather than sampled: a slug added to
   * `RESERVED_SLUGS` without a case holding it to the rule is untested, which
   * is why that constant is exported as a list.
   */
  it.each(RESERVED_SLUGS)("refuses the reserved slug %s under the root domain", (slug) => {
    expect(resolveHostnameClaim(`${slug}.mics.gov.ph`, CONFIG)).toEqual({
      kind: "REFUSED",
      reason: "RESERVED_SUBDOMAIN",
    });
  });

  it("refuses a name deeper than a slug under the root domain", () => {
    // `a.b.mics.gov.ph` is not the tenant `a.b`: tenant resolution reads no
    // tenant out of it, so a row holding it could never serve anybody.
    expect(resolveHostnameClaim("a.b.mics.gov.ph", CONFIG)).toEqual({
      kind: "REFUSED",
      reason: "RESERVED_SUBDOMAIN",
    });
  });

  it("tells the platform's own hostname apart from a reserved slug", () => {
    // The distinction this verdict adds over `resolvePlatformSubdomain`, which
    // folds both into one `RESERVED_HOSTNAME`.
    const platform = resolveHostnameClaim("mics.gov.ph", CONFIG);
    const reserved = resolveHostnameClaim("admin.mics.gov.ph", CONFIG);

    expect(platform).not.toEqual(reserved);
  });
});

describe("the deployment's configuration deciding the answer", () => {
  it("reads the same hostname as a custom domain under a different root", () => {
    const elsewhere: HostnameConfig = {
      platformHostnames: ["portal.example.com"],
      rootDomain: "example.com",
    };

    expect(resolveHostnameClaim("sanroque.mics.gov.ph", elsewhere)).toMatchObject({
      kind: "CLAIMABLE",
      domainType: "CUSTOM_DOMAIN",
    });
  });

  it("refuses a hostname that is the platform's only in this deployment", () => {
    expect(resolveHostnameClaim("localhost:3000", CONFIG)).toMatchObject({
      reason: "PLATFORM_HOSTNAME",
    });
    expect(
      resolveHostnameClaim("localhost:3000", {
        platformHostnames: ["mics.gov.ph"],
        rootDomain: "mics.gov.ph",
      }),
    ).toMatchObject({ kind: "CLAIMABLE", domainType: "CUSTOM_DOMAIN" });
  });
});
