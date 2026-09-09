import { revalidateTag } from "next/cache";

import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

/**
 * The cache tags a tenant's cached reads carry, and the one way they are
 * invalidated (ADR-0004).
 *
 * Coarse on purpose. Per-record tags were rejected because a resident row
 * feeds lists, dashboards and duplicate review, so the set of tags it belongs
 * to is not knowable at the write site; over-invalidation is accepted, a stale
 * list after a save is not.
 *
 * Every tag begins with the municipality id, so a write can only ever
 * invalidate its own tenant's reads. A tag is a plain string in Next's cache
 * and matches exactly — there is no wildcard — which is why the section list
 * below is closed rather than free text.
 */

/** The tenant-wide tag every cached read of the tenant carries. */
export function tenantCacheTag(municipalityId: string): string {
  return `t:${municipalityId}`;
}

/**
 * The coarse sections a read belongs to and a write invalidates (ADR-0004).
 * A closed union, so a section name cannot be misspelled at one of the two
 * ends and quietly never match.
 */
export const TENANT_CACHE_SECTIONS = [
  "residents",
  "dashboard",
  "duplicates",
  "audit",
] as const;

export type TenantCacheSection = (typeof TENANT_CACHE_SECTIONS)[number];

export function tenantSectionTag(
  municipalityId: string,
  section: TenantCacheSection,
): string {
  return `${tenantCacheTag(municipalityId)}:${section}`;
}

/**
 * The tags one cached read is stored under: the tenant-wide one, plus a tag
 * for each section the read draws on.
 *
 * Both, rather than only the sections: a read that declares no section still
 * has to be reachable by the tenant-wide flush, and a read that declares one
 * has to be reachable by the write that touched it.
 */
export function tenantCacheTags(
  municipalityId: string,
  sections: readonly TenantCacheSection[] = [],
): string[] {
  return [
    tenantCacheTag(municipalityId),
    ...sections.map((section) => tenantSectionTag(municipalityId, section)),
  ];
}

/**
 * Invalidates the tenant's cached reads after a write commits (ADR-0004).
 *
 * Called with the sections the write touched; called with none, it flushes
 * everything cached for the tenant, which is what a change with no obvious
 * section — branding, a domain, a setting — has to do.
 *
 * `{ expire: 0 }` rather than a stale-while-revalidate profile, and
 * `revalidateTag` rather than `updateTag`: writes are REST route handlers
 * (ADR-0001), where `updateTag` is not available, and the next read after a
 * save must reflect the save rather than being served the list it replaced.
 *
 * Takes a `TenantRequestContext` rather than an id, so the tenant being
 * invalidated is the resolved one and cannot be a value a caller supplied
 * (CODING_STANDARDS 1.1, 1.2).
 */
export function revalidateTenantCache(
  context: TenantRequestContext,
  sections: readonly TenantCacheSection[] = [],
): void {
  // The tenant-wide tag always, whatever the write named: every cached read
  // carries it, and a read that declared no section would otherwise survive
  // the save that invalidated it. This is the over-invalidation the ADR
  // accepts — a stale list after a save is what it does not.
  for (const tag of tenantCacheTags(context.municipalityId, sections)) {
    revalidateTag(tag, { expire: 0 });
  }
}
