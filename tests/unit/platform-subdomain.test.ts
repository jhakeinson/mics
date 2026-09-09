import { describe, expect, it } from "vitest";

import { RESERVED_SLUGS } from "@/lib/tenant/hostname";
// Imported from the file rather than the module's barrel: the barrel also
// exports the assignment, which reaches the database client, and the unit
// project deliberately has no environment (CODING_STANDARDS 8.1).
import { resolvePlatformSubdomain } from "@/modules/domains/platform-subdomain";

/**
 * Ticket #31's pure seam: which hostnames a super administrator may assign,
 * and the single form each one is stored as (PRD §8.2, §12).
 *
 * A unit test because the question needs no database (CODING_STANDARDS 8.1),
 * and because "two spellings of the same host cannot both be assigned" is a
 * property of the normalization rather than of the UNIQUE constraint that
 * backs it up. What the constraint does when two requests race is
 * `tests/integration/subdomain-assignment.test.ts`.
 */

const config = {
  platformHostnames: ["localhost:3000", "mics.example.com"],
  rootDomain: "mics.example.com",
};

describe("a platform subdomain of the root domain", () => {
  it("is assignable, and carries the slug it will serve on", () => {
    expect(resolvePlatformSubdomain("sanroque.mics.example.com", config)).toEqual({
      kind: "ASSIGNABLE",
      hostname: "sanroque.mics.example.com",
      slug: "sanroque",
    });
  });

  it.each([
    ["uppercase", "SanRoque.MICS.example.com"],
    ["a port", "sanroque.mics.example.com:3000"],
    ["the fully qualified trailing dot", "sanroque.mics.example.com."],
    ["surrounding whitespace", "  sanroque.mics.example.com  "],
  ])("collapses %s to the one form the column stores", (_case, raw) => {
    expect(resolvePlatformSubdomain(raw, config)).toMatchObject({
      kind: "ASSIGNABLE",
      hostname: "sanroque.mics.example.com",
    });
  });

  it("classifies a .localhost subdomain exactly as a production one (§10)", () => {
    expect(
      resolvePlatformSubdomain("sanroque.localhost:3000", {
        platformHostnames: ["localhost:3000"],
        rootDomain: "localhost:3000",
      }),
    ).toEqual({ kind: "ASSIGNABLE", hostname: "sanroque.localhost", slug: "sanroque" });
  });
});

describe("a hostname that may not be assigned", () => {
  it.each([undefined, null, "", "http://sanroque.mics.example.com", "not a host", "a/b"])(
    "refuses %s as malformed rather than throwing (CODING_STANDARDS 2.1)",
    (raw) => {
      expect(resolvePlatformSubdomain(raw, config)).toEqual({
        kind: "REJECTED",
        reason: "MALFORMED_HOSTNAME",
      });
    },
  );

  it.each(["mics.example.com", "localhost:3000"])(
    "refuses the platform's own hostname %s (§8.1)",
    (raw) => {
      expect(resolvePlatformSubdomain(raw, config)).toEqual({
        kind: "REJECTED",
        reason: "RESERVED_HOSTNAME",
      });
    },
  );

  it.each(RESERVED_SLUGS)("refuses the reserved slug %s", (slug) => {
    expect(resolvePlatformSubdomain(`${slug}.mics.example.com`, config)).toEqual({
      kind: "REJECTED",
      reason: "RESERVED_HOSTNAME",
    });
  });

  it("refuses a deeper name than one label, which is no tenant slug", () => {
    expect(resolvePlatformSubdomain("a.b.mics.example.com", config)).toEqual({
      kind: "REJECTED",
      reason: "RESERVED_HOSTNAME",
    });
  });

  it("refuses a municipality's own domain, which Phase 11 verifies (§8.3)", () => {
    expect(resolvePlatformSubdomain("mis.sanroque.gov.ph", config)).toEqual({
      kind: "REJECTED",
      reason: "NOT_A_PLATFORM_SUBDOMAIN",
    });
  });
});
