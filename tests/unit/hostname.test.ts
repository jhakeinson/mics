import { describe, expect, it } from "vitest";

import { normalizeHostname, resolveHostname } from "@/lib/tenant/hostname";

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

  it.each([undefined, null, "", "  ", "not a host", "a/b", "-leading.test", "under_score.test"])(
    "rejects %p",
    (input) => {
      expect(normalizeHostname(input)).toBe(null);
    },
  );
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
    });
  });

  it("resolves .localhost subdomains the same way (PRD §10)", () => {
    expect(
      resolveHostname("examplecity.localhost:3000", {
        platformHostnames: ["localhost:3000"],
        rootDomain: "localhost",
      }),
    ).toEqual({ kind: "PLATFORM_SUBDOMAIN", slug: "examplecity" });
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

  it.each(["www", "api", "admin", "clerk"])("refuses the reserved slug %s", (slug) => {
    expect(resolveHostname(`${slug}.mics.example.com`, config)).toEqual({
      kind: "PLATFORM",
    });
  });

  it("returns null for an unusable hostname", () => {
    expect(resolveHostname("", config)).toBe(null);
    expect(resolveHostname(undefined, config)).toBe(null);
  });
});
