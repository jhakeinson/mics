import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

/**
 * ADR-0004's invalidation: which tags a cached read is stored under, and what a
 * write revalidates when it commits.
 *
 * `next/cache` is replaced because `revalidateTag` needs a request store to
 * write to, and the unit project runs none. What the module is responsible for
 * is the tags and the profile, and both are observable here.
 */
const revalidated = vi.hoisted(() => ({
  calls: [] as { tag: string; profile: unknown }[],
}));

vi.mock("next/cache", () => ({
  revalidateTag: (tag: string, profile: unknown) => {
    revalidated.calls.push({ tag, profile });
  },
}));

const {
  TENANT_CACHE_SECTIONS,
  revalidateTenantCache,
  tenantCacheTag,
  tenantCacheTags,
  tenantSectionTag,
} = await import("@/lib/api/tenant-cache");

const SAN_ROQUE = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const EXAMPLE_CITY = "0192f0e1-4c2a-7f3b-8a11-000000000002";

const context = (municipalityId: string) =>
  ({ municipalityId }) as unknown as TenantRequestContext;

beforeEach(() => {
  revalidated.calls = [];
});

describe("the tags a cached read carries", () => {
  it("names the municipality, so a write can only reach its own tenant's reads", () => {
    expect(tenantCacheTag(SAN_ROQUE)).toBe(`t:${SAN_ROQUE}`);
    expect(tenantSectionTag(SAN_ROQUE, "residents")).toBe(`t:${SAN_ROQUE}:residents`);
  });

  it("carries the tenant-wide tag as well as each section's", () => {
    expect(tenantCacheTags(SAN_ROQUE, ["residents", "dashboard"])).toEqual([
      `t:${SAN_ROQUE}`,
      `t:${SAN_ROQUE}:residents`,
      `t:${SAN_ROQUE}:dashboard`,
    ]);
  });

  it("is the tenant-wide tag alone for a read that declares no section", () => {
    expect(tenantCacheTags(SAN_ROQUE)).toEqual([`t:${SAN_ROQUE}`]);
  });

  it("stays inside Next's 256-character tag limit for every section", () => {
    for (const section of TENANT_CACHE_SECTIONS) {
      expect(tenantSectionTag(SAN_ROQUE, section).length).toBeLessThanOrEqual(256);
    }
  });
});

describe("revalidateTenantCache", () => {
  it("revalidates the sections a write touched, and the tenant with them", () => {
    revalidateTenantCache(context(SAN_ROQUE), ["residents", "duplicates"]);

    // The tenant-wide tag as well as the named sections: every cached read
    // carries it, and one that declared no section would otherwise survive the
    // save that invalidated it.
    expect(revalidated.calls.map((call) => call.tag)).toEqual([
      `t:${SAN_ROQUE}`,
      `t:${SAN_ROQUE}:residents`,
      `t:${SAN_ROQUE}:duplicates`,
    ]);
  });

  it("reaches a read that declared no section, whatever the write named", () => {
    revalidateTenantCache(context(SAN_ROQUE), ["residents"]);

    expect(revalidated.calls.map((call) => call.tag)).toContain(`t:${SAN_ROQUE}`);
  });

  it("expires immediately rather than serving the list the write replaced", () => {
    revalidateTenantCache(context(SAN_ROQUE), ["residents"]);


    // Route handlers cannot call `updateTag` (ADR-0001), so read-your-own-writes
    // is bought with `expire: 0` instead of a stale-while-revalidate profile.
    expect(revalidated.calls[0]?.profile).toEqual({ expire: 0 });
  });

  it("flushes the whole tenant when the write belongs to no section", () => {
    revalidateTenantCache(context(SAN_ROQUE));

    expect(revalidated.calls.map((call) => call.tag)).toEqual([`t:${SAN_ROQUE}`]);
  });

  it("never names another municipality's tag", () => {
    revalidateTenantCache(context(SAN_ROQUE), [...TENANT_CACHE_SECTIONS]);

    for (const { tag } of revalidated.calls) {
      expect(tag.startsWith(`t:${SAN_ROQUE}`)).toBe(true);
      expect(tag).not.toContain(EXAMPLE_CITY);
    }
  });
});
