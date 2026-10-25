import { describe, expect, it } from "vitest";

import {
  buildDnsInstructions,
  DEFAULT_DNS_TARGETS,
  isApexHostname,
  verificationRecordName,
  VERIFICATION_RECORD_PREFIX,
  type DnsTargets,
} from "@/modules/domains/dns-instructions";

/**
 * Ticket #137 (PRD §8.3, §12; story 2): the DNS records a municipality's IT
 * team is handed.
 *
 * The pure seam, and the reason there is one: story 2's promise is that the
 * records are exact enough to act on without a support call, and #137 asks for
 * the apex and subdomain cases to be told apart *here* rather than inferred
 * from a rendered page.
 */

const TARGETS: DnsTargets = {
  apexIpv4: "198.51.100.10",
  cnameTarget: "abc123.vercel-dns-017.com",
};

const TOKEN = "kZ8s-token_value";

describe("telling an apex from a name under it", () => {
  it.each([
    ["sanroque.gov.ph", true],
    ["example.com", true],
    ["example.com.ph", true],
    ["portal.sanroque.gov.ph", false],
    ["www.example.com", false],
    ["a.b.example.com", false],
  ])("reads %s as apex = %s", (hostname, apex) => {
    expect(isApexHostname(hostname)).toBe(apex);
  });

  /**
   * The case a label count alone gets wrong, and the reason the multi-label
   * suffix list exists: `sanroque.gov.ph` has three labels and is still the
   * registrable domain, so its registrar needs an `A` record — RFC 1034 §3.6.2
   * forbids a CNAME at a zone apex. Philippine municipalities are the tenants
   * (CONTEXT.md), so this is the case that matters rather than an edge.
   */
  it("reads a Philippine government apex as an apex, not as a subdomain", () => {
    expect(isApexHostname("sanroque.gov.ph")).toBe(true);
    expect(isApexHostname("portal.sanroque.gov.ph")).toBe(false);
  });
});

describe("the records for an apex domain", () => {
  const records = buildDnsInstructions(
    { hostname: "sanroque.gov.ph", verificationToken: TOKEN },
    TARGETS,
  );

  it("asks for an A record at the zone apex", () => {
    expect(records).toContainEqual(
      expect.objectContaining({ type: "A", name: "@", value: TARGETS.apexIpv4 }),
    );
  });

  it("asks for no CNAME, because one at a zone apex is not allowed", () => {
    expect(records.some((record) => record.type === "CNAME")).toBe(false);
  });

  it("carries the token in a TXT record at the documented prefix", () => {
    expect(records).toContainEqual(
      expect.objectContaining({
        type: "TXT",
        name: VERIFICATION_RECORD_PREFIX,
        value: TOKEN,
      }),
    );
  });

  it("asks for exactly two records and no more", () => {
    // The proof and the route, and nothing an administrator has to wonder
    // about: a list with a spare record in it is a support call (story 2).
    expect(records).toHaveLength(2);
  });
});

describe("the records for a subdomain", () => {
  const records = buildDnsInstructions(
    { hostname: "portal.sanroque.gov.ph", verificationToken: TOKEN },
    TARGETS,
  );

  it("asks for a CNAME at the subdomain's own prefix, not at the whole hostname", () => {
    // Vercel's troubleshooting page, "Using the domain as part of the Name
    // argument": for `www.example.com` the name is `www`.
    expect(records).toContainEqual(
      expect.objectContaining({
        type: "CNAME",
        name: "portal",
        value: TARGETS.cnameTarget,
      }),
    );
  });

  it("asks for no A record", () => {
    expect(records.some((record) => record.type === "A")).toBe(false);
  });

  it("puts the TXT record under the subdomain's prefix too", () => {
    // The full name being `_vercel.portal.sanroque.gov.ph`, which is the name
    // the documented `dig TXT _vercel.<domain>` looks up.
    expect(records).toContainEqual(
      expect.objectContaining({
        type: "TXT",
        name: `${VERIFICATION_RECORD_PREFIX}.portal`,
        value: TOKEN,
      }),
    );
  });

  it("handles a deeper name than one label", () => {
    const deeper = buildDnsInstructions(
      { hostname: "mis.portal.sanroque.gov.ph", verificationToken: TOKEN },
      TARGETS,
    );

    expect(deeper).toContainEqual(expect.objectContaining({ name: "mis.portal" }));
    expect(deeper).toContainEqual(
      expect.objectContaining({ name: `${VERIFICATION_RECORD_PREFIX}.mis.portal` }),
    );
  });
});

describe("the two cases answering differently", () => {
  /** #137's eleventh criterion, stated as one assertion. */
  it("gives an apex an A record and a subdomain a CNAME", () => {
    const apex = buildDnsInstructions(
      { hostname: "sanroque.gov.ph", verificationToken: TOKEN },
      TARGETS,
    );
    const subdomain = buildDnsInstructions(
      { hostname: "portal.sanroque.gov.ph", verificationToken: TOKEN },
      TARGETS,
    );

    expect(apex.map((record) => record.type)).toEqual(["TXT", "A"]);
    expect(subdomain.map((record) => record.type)).toEqual(["TXT", "CNAME"]);
  });
});

describe("the provider targets", () => {
  it("uses the deployment's own rather than a constant", () => {
    // Vercel documents both values as per project — "Always use the value shown
    // in your project's domain card" — so a builder that ignored its argument
    // would hand every deployment somebody else's records.
    const records = buildDnsInstructions(
      { hostname: "sanroque.gov.ph", verificationToken: TOKEN },
      { apexIpv4: "203.0.113.9", cnameTarget: "irrelevant.example" },
    );

    expect(records).toContainEqual(expect.objectContaining({ value: "203.0.113.9" }));
  });

  it("falls back to the documented worked-example values", () => {
    const records = buildDnsInstructions({
      hostname: "sanroque.gov.ph",
      verificationToken: TOKEN,
    });

    expect(records).toContainEqual(
      expect.objectContaining({ type: "A", value: DEFAULT_DNS_TARGETS.apexIpv4 }),
    );
  });
});

/**
 * Ticket #138: the name the check looks up is the record the instructions asked
 * for.
 *
 * This is the one way this phase could fail *silently*. If the two spellings
 * ever parted, every municipality would publish a correct record and no domain
 * would ever verify — and neither file would look wrong on its own, because
 * each is internally consistent. So the instruction is expanded into its zone
 * here and asserted to be exactly what `verificationRecordName` asks a resolver
 * for.
 */
describe("the name the instruction creates and the name #138 looks up", () => {
  const txtOf = (hostname: string) =>
    buildDnsInstructions({ hostname, verificationToken: TOKEN }, TARGETS).find(
      (record) => record.type === "TXT",
    )!;

  it.each([
    ["an apex", "sanroque.gov.ph", "sanroque.gov.ph"],
    ["a subdomain", "portal.sanroque.gov.ph", "sanroque.gov.ph"],
    ["a deeper name", "mis.portal.sanroque.gov.ph", "sanroque.gov.ph"],
    ["a two-label apex", "example.com", "example.com"],
  ])("agree for %s", (_case, hostname, zone) => {
    // What an administrator's provider stores: the name field, inside the zone
    // whose apex the registrar gave them.
    const asStored = `${txtOf(hostname).name}.${zone}`;

    expect(asStored).toBe(verificationRecordName(hostname));
  });

  it("is the hostname under the documented prefix", () => {
    // The `dig TXT _vercel.tenant1.com` of Vercel's own troubleshooting step,
    // which is where the prefix came from (see `VERIFICATION_RECORD_PREFIX`).
    expect(verificationRecordName("portal.sanroque.gov.ph")).toBe(
      `${VERIFICATION_RECORD_PREFIX}.portal.sanroque.gov.ph`,
    );
  });
});
