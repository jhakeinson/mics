import { describe, expect, it } from "vitest";

import {
  invitationLandingUrl,
  platformInvitationLandingUrl,
  platformIssuedTenantOrigin,
  tenantOrigin,
  type TenantAddresses,
} from "@/lib/tenant/origin";

/**
 * Where §56.1 sends an invitee once they have set their credentials: their own
 * municipality's portal, and never the platform's hostname or anywhere a
 * `Host` header named (CODING_STANDARDS 1.1, 2.3, 8.1).
 *
 * The host in the answer is always the hostname a verified
 * `municipality_domains` row produced. What the request may contribute is the
 * scheme and the port, and only while it agrees about the host.
 *
 * The request arrives here as its headers rather than as its URL, and that is
 * the fix #65 needed rather than a refactor: `request.url` names the host the
 * *server* is listening on, so a request served as `sanroque.localhost:3000`
 * read as `localhost:3000`, never matched, and emailed every local invitee a
 * link to `https://sanroque.localhost` — no port, wrong scheme, nothing
 * serving it.
 */

const TENANT = "sanroque.localhost";
const CUSTOM = "sanroque.gov.ph";

/** One request's headers, in the shape a route handler is handed them. */
function request(init: Record<string, string>): Headers {
  return new Headers(init);
}

/**
 * A municipality whose primary hostname is the one the request arrived on, and
 * which answers on nothing else — the ordinary case, and the one every test
 * written before #141 was implicitly about.
 *
 * `TenantAddresses` is resolved from `municipality_domains` by
 * `resolveTenantAddresses` and handed in, which is what keeps this file able to
 * state the origin rules without a database (CODING_STANDARDS 8.1). Stated as
 * a literal here rather than imported from a fixture for the reason
 * `tests/unit/domain-status-agreement.test.ts` writes its own table out: a test
 * that read the producer would assert only that it equals itself.
 */
function primaryIs(hostname: string): TenantAddresses {
  return { primaryHostname: hostname, servingHostnames: [hostname] };
}

describe("a request that arrived on the tenant's own hostname", () => {
  it("keeps the port it was served on, which no row records", () => {
    // The regression. `next dev` on port 3000, no proxy and so no
    // `x-forwarded-proto`: plain HTTP, on the port the invitee can actually
    // reach.
    expect(tenantOrigin(TENANT, primaryIs(TENANT), request({ host: "sanroque.localhost:3000" }))).toBe(
      "http://sanroque.localhost:3000",
    );
  });

  it("keeps https for a deployed tenant domain behind a proxy", () => {
    expect(
      tenantOrigin(
        CUSTOM,
        primaryIs(CUSTOM),
        request({ "x-forwarded-host": "sanroque.gov.ph", "x-forwarded-proto": "https" }),
      ),
    ).toBe("https://sanroque.gov.ph");
  });

  /**
   * `x-forwarded-host` wins over `host`, because that is the pair
   * `inboundHostname` already resolves for the proxy and the tenant lookup —
   * behind Vercel, `host` is the deployment's and only the forwarded one is
   * the tenant's (CODING_STANDARDS 1.1).
   */
  it("prefers the forwarded host, which is the one the tenant was resolved from", () => {
    expect(
      tenantOrigin(
        CUSTOM,
        primaryIs(CUSTOM),
        request({
          host: "mics-abc123.vercel.app",
          "x-forwarded-host": "sanroque.gov.ph",
          "x-forwarded-proto": "https",
        }),
      ),
    ).toBe("https://sanroque.gov.ph");
  });

  /**
   * TLS is terminated at the proxy, so the connection this process sees is
   * plaintext even when the visitor's was not: the header is the only honest
   * source, and a request that crossed two proxies carries the client's first.
   */
  it.each([
    ["https", "https://sanroque.gov.ph"],
    ["https,http", "https://sanroque.gov.ph"],
    ["HTTPS", "https://sanroque.gov.ph"],
    ["http", "http://sanroque.gov.ph"],
  ])("reads %o as the scheme the client spoke", (proto, expected) => {
    expect(
      tenantOrigin(
        CUSTOM,
        primaryIs(CUSTOM),
        request({ "x-forwarded-host": "sanroque.gov.ph", "x-forwarded-proto": proto }),
      ),
    ).toBe(expected);
  });

  it("reads a scheme it does not recognise as no proxy at all", () => {
    // Untrusted input like any other header: a value that is not one of the
    // two schemes says nothing, and is not passed on into a URL somebody is
    // emailed (CODING_STANDARDS 2.1).
    expect(
      tenantOrigin(
        CUSTOM,
        primaryIs(CUSTOM),
        request({ "x-forwarded-host": "sanroque.gov.ph", "x-forwarded-proto": "javascript" }),
      ),
    ).toBe("http://sanroque.gov.ph");
  });

  it("drops the port when the request arrived on the default one", () => {
    expect(
      tenantOrigin(
        CUSTOM,
        primaryIs(CUSTOM),
        request({ "x-forwarded-host": "sanroque.gov.ph", "x-forwarded-proto": "https" }),
      ),
    ).toBe("https://sanroque.gov.ph");
  });

  /** The comparison is `normalizeHostname`'s, so case and a trailing dot agree. */
  it.each(["SanRoque.localhost:3000", "sanroque.localhost.:3000"])(
    "matches %o the way the tenant lookup does",
    (host) => {
      expect(tenantOrigin(TENANT, primaryIs(TENANT), request({ host }))).toBe("http://sanroque.localhost:3000");
    },
  );
});

describe("a request that arrived somewhere else", () => {
  /**
   * The case that matters: a `Host` header claiming another origin has no
   * standing to say where this tenant's invitee is sent, so the host is the
   * tenant's and the rest is the only assumption a public deployment can make.
   */
  it.each([
    "attacker.example.com",
    "localhost:3000",
    "examplecity.localhost:3000",
    "sanroque.localhost.attacker.example.com",
  ])("falls back to the tenant's own https origin from %o", (host) => {
    expect(tenantOrigin(TENANT, primaryIs(TENANT), request({ host }))).toBe(`https://${TENANT}`);
  });

  /** A request with no host header at all is a sentinel case, not a 500. */
  it("falls back when no host header names anything", () => {
    expect(tenantOrigin(TENANT, primaryIs(TENANT), request({}))).toBe(`https://${TENANT}`);
  });

  it.each(["", "not a host", "sanroque.localhost:not-a-port"])(
    "falls back from %o",
    (host) => {
      expect(tenantOrigin(TENANT, primaryIs(TENANT), request({ host }))).toBe(`https://${TENANT}`);
    },
  );

  /** A port on the Host header cannot smuggle a different destination in. */
  it("never returns an origin whose host is not the tenant's", () => {
    const origin = tenantOrigin(TENANT, primaryIs(TENANT), request({ host: "evil.test:3000" }));

    expect(new URL(origin).hostname).toBe(TENANT);
  });

  /**
   * Nor can a forwarded host: it is preferred over `host` because a proxy is
   * allowed to rewrite it, which also means a client that reached us directly
   * can set it. Preferred is not trusted — it still has to be this tenant's.
   */
  it("refuses a forwarded host that is not this tenant's", () => {
    expect(
      tenantOrigin(
        TENANT,
        primaryIs(TENANT),
        request({ host: "sanroque.localhost:3000", "x-forwarded-host": "evil.test" }),
      ),
    ).toBe(`https://${TENANT}`);
  });
});

/**
 * #141, criteria 5 and 6 — the pair that cannot both be read literally.
 *
 * Criterion 5 makes the host the municipality's *primary* hostname; criterion 6
 * keeps the scheme and the port coming from the request "only when it arrived
 * on that same hostname". Composed literally the gate compares the inbound
 * hostname against the primary, so the case criterion 5 exists to serve — a
 * request on a non-primary address — loses its scheme and port and becomes
 * `https://sanroque.localhost`: #65's dead link, reintroduced. Criterion 5 is
 * the argued one and wins on host selection; criterion 6's real content is
 * that #65 stays fixed, and what replaces its equality gate is membership of
 * the *municipality's* hostnames. `tenantOrigin`'s docblock argues it out.
 *
 * These are the tests that say so.
 */
describe("a municipality whose primary is not the hostname it was reached on", () => {
  const BOTH: TenantAddresses = {
    primaryHostname: CUSTOM,
    servingHostnames: [CUSTOM, TENANT],
  };

  it("composes the origin from the primary hostname, not the one that arrived", () => {
    // Criterion 5. The administrator is working on the platform subdomain; the
    // invitation still names the address the municipality calls theirs.
    expect(tenantOrigin(TENANT, BOTH, request({ host: "sanroque.gov.ph" }))).toBe(
      "http://sanroque.gov.ph",
    );
  });

  it("takes the scheme and the port from a request on any of its own hostnames", () => {
    // The whole of the resolution. The request arrived on the platform
    // subdomain on port 3000; the host is the primary and the port is the
    // deployment's, because one process behind one proxy answers for both.
    expect(
      tenantOrigin(TENANT, BOTH, request({ host: "sanroque.localhost:3000" })),
    ).toBe("http://sanroque.gov.ph:3000");
  });

  /**
   * The gate that replaced the equality one, doing the job the equality one
   * did. A hostname that is not this municipality's contributes nothing, so a
   * forged `Host` still cannot bend the scheme or smuggle a port — and the host
   * was never the caller's to begin with.
   */
  it.each(["attacker.example.com", "examplecity.localhost:3000", "localhost:3000"])(
    "refuses a scheme and port from %o, which is not one of this tenant's",
    (host) => {
      expect(tenantOrigin(TENANT, BOTH, request({ host }))).toBe(`https://${CUSTOM}`);
    },
  );

  /**
   * Criterion 6, kept where it counts: #65's exact scenario, unchanged by any
   * of the above. `sanroque.localhost` is both the hostname the request arrived
   * on and the municipality's primary, `next dev` speaks plain HTTP on 3052,
   * and the invitee gets a link that actually resolves.
   */
  it("still fixes #65 when the primary is the hostname the request arrived on", () => {
    expect(
      invitationLandingUrl(
        TENANT,
        primaryIs(TENANT),
        request({ host: "sanroque.localhost:3052" }),
      ),
    ).toBe("http://sanroque.localhost:3052/sign-up");
  });

  /** The membership test is `normalizeHostname`'s, as the equality one was. */
  it.each(["SanRoque.localhost:3000", "sanroque.localhost.:3000"])(
    "matches %o against the tenant's hostnames the way the lookup does",
    (host) => {
      expect(tenantOrigin(TENANT, BOTH, request({ host }))).toBe(
        "http://sanroque.gov.ph:3000",
      );
    },
  );
});

/**
 * A municipality with no primary at all, which is legal and reachable: removing
 * the primary domain clears the flag, and nothing promotes a replacement on the
 * municipality's behalf (`removeTenantDomain`). Untested, it would first be
 * discovered in production by an invitation with no address in it.
 */
describe("a municipality that has no primary hostname", () => {
  const NONE: TenantAddresses = {
    primaryHostname: null,
    servingHostnames: [TENANT],
  };

  it("falls back to the hostname the request arrived on, scheme and port intact", () => {
    // Which is what this function did before #141 — the conservative answer,
    // and still a hostname a verified row produced.
    expect(
      tenantOrigin(TENANT, NONE, request({ host: "sanroque.localhost:3000" })),
    ).toBe("http://sanroque.localhost:3000");
  });

  it("still refuses a host that is not this tenant's", () => {
    expect(tenantOrigin(TENANT, NONE, request({ host: "attacker.example.com" }))).toBe(
      `https://${TENANT}`,
    );
  });

  it("sends an invitee to a page that can sign them up", () => {
    expect(
      invitationLandingUrl(TENANT, NONE, request({ host: "sanroque.localhost:3000" })),
    ).toBe("http://sanroque.localhost:3000/sign-up");
  });
});

describe("where the invitation actually sends somebody", () => {
  /**
   * The origin is not a destination. Clerk appends its ticket to this URL and
   * expects the page to finish the sign-up; the municipality's landing page
   * mounts no form, so an invitee sent there read the ticket in their address
   * bar and the invitation stayed pending (#65).
   */
  it("is the tenant's sign-up page, not its front door", () => {
    expect(invitationLandingUrl(TENANT, primaryIs(TENANT), request({ host: "sanroque.localhost:3000" }))).toBe(
      "http://sanroque.localhost:3000/sign-up",
    );
  });

  it("keeps the deployed origin's scheme and host", () => {
    expect(
      invitationLandingUrl(
        CUSTOM,
        primaryIs(CUSTOM),
        request({ "x-forwarded-host": "sanroque.gov.ph", "x-forwarded-proto": "https" }),
      ),
    ).toBe("https://sanroque.gov.ph/sign-up");
  });

  it("falls back to the tenant's own origin, still on the sign-up page", () => {
    // A request that arrived somewhere else contributes nothing, and the
    // invitee still has to land somewhere that can sign them up.
    expect(invitationLandingUrl(TENANT, primaryIs(TENANT), request({ host: "evil.test" }))).toBe(
      `https://${TENANT}/sign-up`,
    );
  });
});

/**
 * §21.4's invitation is issued from the platform's own hostname into a
 * municipality the actor named (#68), so the host never matches by
 * construction — `platformRoute` refuses any request that resolved to a tenant
 * at all (§20.2).
 *
 * Under `tenantOrigin`'s gate that means the fallback on every platform-issued
 * invitation, which is #65's dead link reproduced: `https://sanroque.localhost`,
 * no port, wrong scheme, nothing listening. The scheme and the port are the
 * deployment's rather than either hostname's, so the platform variant takes
 * them; the host is still the verified row's and never the caller's.
 */
describe("an invitation issued from the platform's hostname (#68)", () => {
  it("keeps the port the platform request arrived on", () => {
    expect(platformIssuedTenantOrigin(TENANT, request({ host: "localhost:3000" }))).toBe(
      "http://sanroque.localhost:3000",
    );
  });

  it("keeps the scheme a proxy declared", () => {
    expect(
      platformIssuedTenantOrigin(
        CUSTOM,
        request({ "x-forwarded-host": "mics.gov.ph", "x-forwarded-proto": "https" }),
      ),
    ).toBe("https://sanroque.gov.ph");
  });

  /**
   * The host is composed from the verified row and never echoed from the
   * header, which is the part that matters: a `Host` a caller controls cannot
   * redirect an invitee anywhere.
   *
   * The port and the scheme *are* taken from it, unguarded, and that is stated
   * rather than hidden. Only a `super_admin` reaches this function
   * (`platformRoute`), and the only link they could bend with a forged `Host`
   * is one on an invitation they are sending themselves — so the gate
   * `tenantOrigin` carries would cost every local invitation its port to defend
   * against nobody.
   */
  it("takes only the port and the scheme from the request, never the host", () => {
    expect(
      platformIssuedTenantOrigin(TENANT, request({ host: "evil.test:8443" })),
    ).toBe("http://sanroque.localhost:8443");
  });

  it("falls back to the tenant's own origin when there is no inbound host", () => {
    expect(platformIssuedTenantOrigin(TENANT, request({}))).toBe(`https://${TENANT}`);
  });

  it("still lands the invitee on their own municipality's sign-up page", () => {
    expect(
      platformInvitationLandingUrl(TENANT, request({ host: "localhost:3000" })),
    ).toBe("http://sanroque.localhost:3000/sign-up");
  });
});
