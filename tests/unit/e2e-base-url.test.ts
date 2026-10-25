import { describe, expect, it } from "vitest";

import {
  platformHostname,
  tenantBaseUrl,
  withPlatformPort,
} from "../e2e/fixtures/base-url";

describe("tenantBaseUrl", () => {
  it("serves loopback hostnames over http", () => {
    expect(tenantBaseUrl("localhost:3000")).toBe("http://localhost:3000");
    expect(tenantBaseUrl("127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
  });

  it("serves a .localhost tenant subdomain over http (PRD §10)", () => {
    // RFC 6761 reserves `.localhost` as loopback, and it is how a local run
    // browses two municipalities. Sending it to https would meet a dev server
    // that speaks none.
    expect(tenantBaseUrl("sanroque.localhost:3000")).toBe("http://sanroque.localhost:3000");
    expect(tenantBaseUrl("nowhere.localhost")).toBe("http://nowhere.localhost");
  });

  it("serves a reserved .test custom domain over http (#142)", () => {
    // RFC 2606's `.test` is never delegated, so a name under it reaches only
    // the local server a resolver rule points it at — the seeded custom
    // domain's case, which cannot be a `.localhost` name.
    expect(tenantBaseUrl("portal.sanroque.test:3000")).toBe("http://portal.sanroque.test:3000");
  });

  it("serves a tenant domain over https", () => {
    // A real municipality hostname is TLS-served, and a browser treats the two
    // origins as different for cookies and secure contexts.
    expect(tenantBaseUrl("sanroque.mics.example.com")).toBe(
      "https://sanroque.mics.example.com",
    );
  });

  it("keeps two municipalities on two origins", () => {
    // The property Phase 2's isolation tests rest on: the same journey, the
    // other tenant's hostname (CODING_STANDARDS 1.1).
    expect(tenantBaseUrl("sanroque.mics.example.com")).not.toBe(
      tenantBaseUrl("bacolod.mics.example.com"),
    );
  });

  it("normalizes case, surrounding space and a trailing slash", () => {
    expect(tenantBaseUrl("  SanRoque.MICS.example.com/ ")).toBe(
      "https://sanroque.mics.example.com",
    );
  });

  it.each([
    ["an empty hostname", ""],
    ["only whitespace", "   "],
    ["a scheme", "https://sanroque.mics.example.com"],
    ["a path", "sanroque.mics.example.com/dashboard"],
    ["credentials", "user:pass@sanroque.mics.example.com"],
    ["a query string", "localhost:3000?municipalityId=other"],
  ])("refuses %s", (_label, input) => {
    // Failing loudly beats opening a browser against the wrong origin.
    expect(() => tenantBaseUrl(input)).toThrow(/tenant hostname/);
  });
});

describe("platformHostname", () => {
  it("takes the first entry of PLATFORM_HOSTNAMES", () => {
    expect(platformHostname({ PLATFORM_HOSTNAMES: "mics.example.com,localhost:3000" })).toBe(
      "mics.example.com",
    );
  });

  it("tolerates the spacing a comma-separated list attracts", () => {
    expect(platformHostname({ PLATFORM_HOSTNAMES: " , localhost:3000 , x.test " })).toBe(
      "localhost:3000",
    );
  });

  it("falls back to the development server when unset", () => {
    expect(platformHostname({})).toBe("localhost:3000");
    expect(platformHostname({ PLATFORM_HOSTNAMES: "" })).toBe("localhost:3000");
  });
});

describe("withPlatformPort", () => {
  it("puts a seeded hostname on the port the run listens on", () => {
    // The seed stores `sanroque.localhost`; the browser has to be told :3000.
    expect(
      withPlatformPort("sanroque.localhost", { PLATFORM_HOSTNAMES: "localhost:3000" }),
    ).toBe("sanroque.localhost:3000");
  });

  it("leaves the hostname alone when the platform names no port", () => {
    expect(
      withPlatformPort("sanroque.mics.example.com", {
        PLATFORM_HOSTNAMES: "mics.example.com",
      }),
    ).toBe("sanroque.mics.example.com");
  });

  it("falls back to the same default port as the base URL", () => {
    // Unset PLATFORM_HOSTNAMES defaults to localhost:3000 in `serverEnv()`,
    // so the tenant origin has to land on the same port.
    expect(withPlatformPort("sanroque.localhost", {})).toBe("sanroque.localhost:3000");
  });
});
