import { describe, expect, it } from "vitest";

import { tenantOrigin } from "@/lib/tenant/origin";

/**
 * Where §56.1 sends an invitee once they have set their credentials: their own
 * municipality's portal, and never the platform's hostname or anywhere a
 * `Host` header named (CODING_STANDARDS 1.1, 2.3, 8.1).
 *
 * The host in the answer is always the hostname a verified
 * `municipality_domains` row produced. What the request may contribute is the
 * scheme and the port, and only while it agrees about the host.
 */

const TENANT = "sanroque.localhost";
const CUSTOM = "sanroque.gov.ph";

describe("a request that arrived on the tenant's own hostname", () => {
  it("keeps the scheme and port it was served on, which no row records", () => {
    expect(tenantOrigin(TENANT, "http://sanroque.localhost:3000/api/users/invitations")).toBe(
      "http://sanroque.localhost:3000",
    );
  });

  it("keeps https for a deployed tenant domain", () => {
    expect(tenantOrigin(CUSTOM, "https://sanroque.gov.ph/api/users/invitations")).toBe(
      "https://sanroque.gov.ph",
    );
  });

  /** The comparison is `normalizeHostname`'s, so case and a trailing dot agree. */
  it.each([
    "http://SanRoque.localhost:3000/x",
    "http://sanroque.localhost.:3000/x",
  ])("matches %o the way the tenant lookup does", (url) => {
    expect(tenantOrigin(TENANT, url)).toBe("http://sanroque.localhost:3000");
  });
});

describe("a request that arrived somewhere else", () => {
  /**
   * The case that matters: a `Host` header claiming another origin has no
   * standing to say where this tenant's invitee is sent, so the host is the
   * tenant's and the rest is the only assumption a public deployment can make.
   */
  it.each([
    "http://attacker.example.com/api/users/invitations",
    "http://localhost:3000/api/users/invitations",
    "http://examplecity.localhost:3000/api/users/invitations",
    "http://sanroque.localhost.attacker.example.com/x",
  ])("falls back to the tenant's own https origin from %o", (url) => {
    expect(tenantOrigin(TENANT, url)).toBe(`https://${TENANT}`);
  });

  /** A URL that does not parse is a sentinel case, not a 500 (CODING_STANDARDS 2.1). */
  it.each(["", "not a url", "/api/users/invitations"])("falls back from %o", (url) => {
    expect(tenantOrigin(TENANT, url)).toBe(`https://${TENANT}`);
  });

  /** A port on the Host header cannot smuggle a different destination in. */
  it("never returns an origin whose host is not the tenant's", () => {
    const origin = tenantOrigin(TENANT, "http://evil.test:3000/x");

    expect(new URL(origin).hostname).toBe(TENANT);
  });
});
