import { describe, expect, it } from "vitest";

import { platformHostname, tenantBaseUrl } from "../e2e/fixtures/base-url";

describe("tenantBaseUrl", () => {
  it("serves loopback hostnames over http", () => {
    expect(tenantBaseUrl("localhost:3000")).toBe("http://localhost:3000");
    expect(tenantBaseUrl("127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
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
