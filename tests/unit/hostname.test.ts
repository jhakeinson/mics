import { describe, expect, it } from "vitest";

import { inboundHostname } from "@/lib/tenant/headers";
import {
  RESERVED_SLUGS,
  normalizeHostname,
  resolveHostname,
} from "@/lib/tenant/hostname";

const config = {
  platformHostnames: ["localhost:3000", "mics.example.com"],
  rootDomain: "mics.example.com",
};

describe("normalizeHostname", () => {
  it("lowercases and strips the port", () => {
    expect(normalizeHostname("SanRoque.Localhost:3000")).toBe("sanroque.localhost");
  });

  it("strips the trailing root dot", () => {
    expect(normalizeHostname("sanroque.mics.example.com.")).toBe(
      "sanroque.mics.example.com",
    );
  });

  it("unwraps a bracketed IPv6 host", () => {
    expect(normalizeHostname("[::1]:3000")).toBe(null);
  });

  it.each([
    undefined,
    null,
    "",
    "  ",
    "not a host",
    "a/b",
    "-leading.test",
    "under_score.test",
    // A malformed Host header is an expected input, not an exception
    // (CODING_STANDARDS 2.1). These are the shapes an attacker sends to see
    // what the parser does with them.
    "trailing-.test",
    "double..dot.test",
    ".leading.dot.test",
    "host name.test",
    "sanroque.localhost:notaport",
    "http://sanroque.localhost",
    "sanroque.localhost/../admin",
    "sanroque.localhost#fragment",
    "sanroque.localhost?municipalityId=123",
    "user@sanroque.localhost",
    "sanroque.localhost\r\nx-injected: 1",
    "sanroque.localhost%00",
    "sanroque.lócalhost",
  ])("rejects %p", (input) => {
    expect(normalizeHostname(input)).toBe(null);
  });
});

describe("resolveHostname", () => {
  it("treats a configured platform hostname as the platform", () => {
    expect(resolveHostname("mics.example.com", config)).toEqual({ kind: "PLATFORM" });
    expect(resolveHostname("localhost:3000", config)).toEqual({ kind: "PLATFORM" });
  });

  it("extracts a tenant slug from a platform subdomain", () => {
    expect(resolveHostname("sanroque.mics.example.com", config)).toEqual({
      kind: "PLATFORM_SUBDOMAIN",
      slug: "sanroque",
      hostname: "sanroque.mics.example.com",
    });
  });

  it("resolves .localhost subdomains the same way (PRD §10)", () => {
    expect(
      resolveHostname("examplecity.localhost:3000", {
        platformHostnames: ["localhost:3000"],
        rootDomain: "localhost",
      }),
    ).toEqual({
      // The normalized hostname travels with the slug, because it is the key
      // `municipality_domains` is looked up by.
      kind: "PLATFORM_SUBDOMAIN",
      slug: "examplecity",
      hostname: "examplecity.localhost",
    });
  });

  it("treats an unrelated hostname as a custom domain", () => {
    expect(resolveHostname("mis.sanroque.gov.ph", config)).toEqual({
      kind: "CUSTOM_DOMAIN",
      hostname: "mis.sanroque.gov.ph",
    });
  });

  it("refuses to read a multi-label prefix as a slug", () => {
    expect(resolveHostname("a.b.mics.example.com", config)).toEqual({ kind: "PLATFORM" });
  });

  it.each([...RESERVED_SLUGS])("refuses the reserved slug %s", (slug) => {
    // Every one of them, not a sample: a slug added to the set without a test
    // is a slug nothing holds to the rule.
    expect(resolveHostname(`${slug}.mics.example.com`, config)).toEqual({
      kind: "PLATFORM",
    });
  });

  it.each([...RESERVED_SLUGS])(
    "refuses the reserved slug %s on a .localhost root too (PRD §10)",
    (slug) => {
      // Local development must behave as production does, so a reserved slug
      // is reserved on both roots.
      expect(
        resolveHostname(`${slug}.localhost:3000`, {
          platformHostnames: ["localhost:3000"],
          rootDomain: "localhost",
        }),
      ).toEqual({ kind: "PLATFORM" });
    },
  );

  it("reserves a slug case-insensitively and with a port attached", () => {
    expect(resolveHostname("ADMIN.mics.example.com:8443", config)).toEqual({
      kind: "PLATFORM",
    });
  });

  it("does not reserve a slug that merely starts with a reserved one", () => {
    // "api" is reserved; "apitong" is a plausible municipality slug.
    expect(resolveHostname("apitong.mics.example.com", config)).toEqual({
      kind: "PLATFORM_SUBDOMAIN",
      slug: "apitong",
      hostname: "apitong.mics.example.com",
    });
  });

  it.each([
    "not a host",
    "a/b",
    "under_score.mics.example.com",
    "-leading.mics.example.com",
    "sanroque.mics.example.com/../admin",
    "sanroque.mics.example.com?municipalityId=123",
  ])("returns null for the malformed host %p", (host) => {
    expect(resolveHostname(host, config)).toBe(null);
  });

  it("returns null for an unusable hostname", () => {
    expect(resolveHostname("", config)).toBe(null);
    expect(resolveHostname(undefined, config)).toBe(null);
  });
});

describe("inboundHostname", () => {
  it("prefers the forwarded host, which is the one a proxy may rewrite", () => {
    const headers = new Headers({
      host: "localhost:3000",
      "x-forwarded-host": "sanroque.mics.example.com",
    });

    expect(inboundHostname(headers)).toBe("sanroque.mics.example.com");
  });

  it("falls back to the Host header", () => {
    expect(inboundHostname(new Headers({ host: "sanroque.localhost:3000" }))).toBe(
      "sanroque.localhost:3000",
    );
  });

  it("returns null when neither header is present", () => {
    expect(inboundHostname(new Headers())).toBe(null);
  });
});
