import type { SchemaDatabase } from "@/db/client";
import { municipalityBranding } from "@/db/schema";
import { tenantOwned } from "@/db/tenant-scope";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

import type { UpdateBrandingInput } from "./contract";

/**
 * The tenant's branding row (PRD §17, §19), read and written.
 *
 * Every function takes a `TenantRequestContext` first, so a call without a
 * tenant fails to compile (ADR-0002), and the predicate is applied here through
 * `tenantOwned` rather than by a caller (§61, CODING_STANDARDS 1.2). The tenant
 * is the hostname-resolved one; there is no parameter that could name another,
 * which is why an id in a request body takes no part in any of this (§14,
 * CODING_STANDARDS 1.1).
 *
 * The scope is not narrowed further and there is no `barangay_id` to narrow
 * by: branding belongs to the municipality as a whole. That the actor's scope
 * must be a municipality-wide one is decided at the route boundary, where the
 * permission is checked (CODING_STANDARDS 1.3).
 */

/** A municipality's appearance, as §19 stores it. */
export type BrandingRecord = {
  id: string;
  appName: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  primaryColor: string | null;
  secondaryColor: string | null;
  accentColor: string | null;
  headerText: string | null;
  footerText: string | null;
  updatedAt: Date;
};

const RECORD_COLUMNS = {
  id: municipalityBranding.id,
  appName: municipalityBranding.appName,
  logoUrl: municipalityBranding.logoUrl,
  faviconUrl: municipalityBranding.faviconUrl,
  primaryColor: municipalityBranding.primaryColor,
  secondaryColor: municipalityBranding.secondaryColor,
  accentColor: municipalityBranding.accentColor,
  headerText: municipalityBranding.headerText,
  footerText: municipalityBranding.footerText,
  updatedAt: municipalityBranding.updatedAt,
};

/**
 * The tenant's branding, or `null` when it has none.
 *
 * The absence is a real answer rather than a failure: a municipality with no
 * branding row renders the platform theme (§64.1, story 12), and telling the
 * caller "nothing" is what lets it do that.
 */
export async function findBranding(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<BrandingRecord | null> {
  const [row] = await db
    .select(RECORD_COLUMNS)
    .from(municipalityBranding)
    .where(tenantOwned(context, municipalityBranding))
    .limit(1);

  return row ?? null;
}

/**
 * The tenant's branding row under a write lock, creating an empty one if the
 * tenant has never had branding.
 *
 * Two things are true afterwards that a plain `SELECT … FOR UPDATE` could not
 * make true together. The row exists, so a first save and a later edit are the
 * same operation and the audit row can name the entity either way; and it is
 * locked, so the before value the audit row claims is the one the update is
 * applied to — under READ COMMITTED two concurrent edits would otherwise both
 * read the same `previous` and the second entry would name values that were
 * never current (§46).
 *
 * The insert comes first for the same reason: a lock cannot be taken on a row
 * that is not there, so two administrators saving branding for the first time
 * at once would both insert and one would fail on the unique constraint.
 * `onConflictDoNothing` makes the second wait for the first and then read what
 * it wrote. An empty row is not a branding decision — every column is
 * nullable and absent means "use the platform theme" (§64.1) — and it only
 * survives if the transaction it was created in commits.
 *
 * Only callable inside a transaction, which every caller is.
 */
export async function lockBranding(
  context: TenantRequestContext,
  tx: SchemaDatabase,
): Promise<BrandingRecord> {
  await tx
    .insert(municipalityBranding)
    .values({ municipalityId: context.municipalityId })
    .onConflictDoNothing({ target: municipalityBranding.municipalityId });

  const [row] = await tx
    .select(RECORD_COLUMNS)
    .from(municipalityBranding)
    .where(tenantOwned(context, municipalityBranding))
    .limit(1)
    .for("update");

  // The insert above guarantees a row for this tenant, and the predicate is
  // the tenant's own; the assertion narrows the array type rather than
  // assuming anything about the database.
  return row!;
}

/**
 * The one asset column an upload publishes to, and the URL it publishes.
 *
 * A separate type from `UpdateBrandingInput` because the two arrive by
 * different doors. `contract.ts` deliberately has no `logoUrl` or `faviconUrl`
 * — a free-text URL there would let an administrator point the header at
 * anything on the internet (#41) — so the only way a URL reaches this column
 * is an upload that produced it, and the type says so by not being a string
 * the contract could have parsed.
 */
export type BrandingAssetPatch = { logoUrl: string } | { faviconUrl: string };

/** Everything that may be written to the branding row, by either door. */
export type BrandingWritePatch = UpdateBrandingInput | BrandingAssetPatch;

/**
 * Applies the patch to the tenant's branding.
 *
 * The patch is the parsed contract, so a key it does not carry is not supplied
 * and Drizzle leaves that column alone — the same reading `buildAuditDiff`
 * takes, which is why the one object goes to both.
 */
export async function applyBrandingPatch(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  patch: BrandingWritePatch,
): Promise<BrandingRecord> {
  const [row] = await tx
    .update(municipalityBranding)
    .set(patch)
    .where(tenantOwned(context, municipalityBranding))
    .returning(RECORD_COLUMNS);

  // `lockBranding` runs first in the same transaction and holds the row, so
  // there is one to update.
  return row!;
}
