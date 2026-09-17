import { readFileSync } from "node:fs";
import { join } from "node:path";

import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { domainStatusFor, municipalityDomains } from "@/db/schema";

/**
 * What must hold about `is_primary` and about removal, stated where it can be
 * checked without a database (PRD §12; ticket #141, criteria 3, 4, 7 and 13).
 *
 * The *behaviour* of a promotion and a removal is proven against Postgres, in
 * `tests/integration/domain-primary.test.ts` and
 * `tests/integration/domain-removal.test.ts` — a demote-then-promote inside one
 * transaction, two promotions racing, a hostname that stops resolving. What
 * lives here is the set of facts those tests depend on and could not
 * distinguish a regression in: that the backstop exists and is the right
 * backstop, that nothing in the resolution path has learned to read
 * `is_primary`, and that a removal has only two states to write.
 *
 * Source scans for the last two, because they are statements about the
 * *absence* of code. A test that resolved a demoted hostname and found it
 * serving would pass equally well against a build that had grown a redirect it
 * happened not to exercise; a scan says the redirect is not there at all.
 */

const SRC = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("the partial unique index, which is the backstop and not the mechanism", () => {
  const { indexes } = getTableConfig(municipalityDomains);
  const primary = indexes.find(
    (index) => index.config.name === "municipality_domains_one_primary_idx",
  );

  it("is declared, because criterion 3 is what survives a race", () => {
    expect(primary).toBeDefined();
  });

  it("is unique and on the municipality alone", () => {
    // On `(municipality_id)` rather than on `(municipality_id, is_primary)`:
    // the second would permit two primaries and forbid two non-primaries, which
    // is the constraint backwards.
    expect(primary?.config.unique).toBe(true);
    expect(
      primary?.config.columns.map((column) => ("name" in column ? column.name : null)),
    ).toEqual(["municipality_id"]);
  });

  it("is partial, so a municipality may have no primary at all", () => {
    // Zero primaries is legal and is what removing the primary leaves — a
    // partial index does not constrain the rows outside its predicate. An
    // unconditional unique index would have made removal of the primary
    // impossible without promoting something in its place, which is a policy
    // decision this ticket deliberately does not make.
    expect(primary?.config.where).toBeDefined();
  });
});

describe("promotion changes what is canonical and never what resolves", () => {
  /**
   * Criterion 7, and story 8: promoting a custom domain demotes the platform
   * subdomain, and the subdomain keeps answering. It holds because
   * `findTenantByHostname`'s predicate has never read `is_primary` — so this is
   * a statement about that file rather than about the promotion.
   */
  it("keeps `is_primary` out of tenant resolution entirely", () => {
    const resolution = SRC("src/modules/tenants/resolution.ts");

    expect(resolution).not.toContain("isPrimary");
    // The two columns it does read, named so a predicate that lost one of them
    // fails here as well as in the integration suite.
    expect(resolution).toContain("eq(municipalityDomains.isActive, true)");
    expect(resolution).toContain("eq(municipalityDomains.isVerified, true)");
  });

  /**
   * "…and nothing redirects away from it." The proxy is the one layer that
   * could, and it does not know a primary hostname exists.
   */
  it.each(["src/proxy.ts", "src/modules/tenants/resolution.ts"])(
    "%s sends nobody to a canonical hostname",
    (path) => {
      expect(SRC(path)).not.toContain("isPrimary");
    },
  );
});

describe("a removal has exactly two states to write", () => {
  /**
   * The removal derives its status from the row's own proof rather than
   * stating one, so these are the only two rows it can produce — the two
   * `tests/unit/domain-status-agreement.test.ts` lists under #141. A third
   * would mean a removal had invented a lifecycle position.
   */
  it("returns a proven domain to VERIFIED — no longer serving, still proven", () => {
    expect(domainStatusFor({ isVerified: true, isActive: false })).toBe("VERIFIED");
  });

  it("leaves an unproven one PENDING_VERIFICATION", () => {
    expect(domainStatusFor({ isVerified: false, isActive: false })).toBe(
      "PENDING_VERIFICATION",
    );
  });

  /**
   * And it is never re-entered. `removed_at IS NULL` is what stops a stale
   * screen's "check again" re-verifying a retired address and stops #140's
   * sweep — which reads verified, dark domains without knowing why each is dark
   * — putting one back in front of a tenant's data.
   */
  it("guards both lifecycle writes with `removed_at IS NULL`", () => {
    const repository = SRC("src/modules/domains/tenant-repository.ts");
    const guards = repository.match(/isNull\(municipalityDomains\.removedAt\)/g) ?? [];

    // Four: the verification check, the activation attempt, the promotion, and
    // the removal's own idempotence.
    expect(guards.length).toBe(4);
  });

  /** Criterion 10: nothing in this module deletes a domain row. */
  it.each([
    "src/modules/domains/removal.ts",
    "src/modules/domains/tenant-repository.ts",
    "src/modules/domains/repository.ts",
  ])("%s has no delete path", (path) => {
    expect(SRC(path)).not.toContain(".delete(");
  });
});
