import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { findBranding, updateBranding } from "@/modules/branding";
import { updateBrandingInput } from "@/modules/branding/contract";

import { requireBrandingEditor, requireBrandingReader } from "./authorize";
import { brandingPayload, type BrandingReadPayload } from "./payload";

/**
 * The tenant's branding (PRD §17, §19) — read and changed through the same
 * §62 pipeline every other surface uses (ADR-0001).
 *
 * There is no id in the path and none in the body. The row this answers for and
 * the row it writes are the hostname-resolved tenant's, and the repository
 * applies that predicate itself (§61, CODING_STANDARDS 1.1, 1.2), so a
 * `municipalityId` arriving in a query string, a body or an `x-mics-*` header
 * takes no part in either (§14, §80). An administrator trying to reach another
 * municipality's branding therefore does not meet a check that refuses them by
 * name: they are simply served their own, and on the other tenant's hostname
 * they meet the same `NOT_FOUND` a hostname belonging to nobody gets (§15,
 * CODING_STANDARDS 7.2).
 */

export const GET = apiRoute(async (context) => {
  const tenant = requireBrandingReader(context);
  const branding = await findBranding(tenant, db);

  return apiSuccess<BrandingReadPayload>(branding === null ? null : brandingPayload(branding));
});

/**
 * `PATCH`, because §46 records a diff: a caller sends what it changed, and a
 * field it did not send is left alone rather than cleared. Clearing one is
 * `null`, said explicitly.
 *
 * The transaction goes through `transactionalDb()` rather than `db`: the
 * branding row and its audit row have to commit together (§84,
 * CODING_STANDARDS 4.2, 4.3), and the default driver cannot open a transaction
 * at all.
 */
export const PATCH = apiRoute(async (context, request) => {
  const tenant = requireBrandingEditor(context);

  // Parsed before the transaction opens, so an unreadable colour is refused
  // with nothing written and nothing to roll back (story 7,
  // CODING_STANDARDS 2.3, 2.4).
  const patch = updateBrandingInput.parse(await readJsonBody(request));
  const branding = await updateBranding(tenant, transactionalDb(), patch);

  // After the transaction, not before: a rollback must leave the cached reads
  // describing the row that is actually there. Branding names no section —
  // it colours and titles every page — so this is ADR-0004's tenant-wide
  // flush, which is what makes the save visible on the editor's own cached
  // read of `GET` above and on any other page reading the tenant (#40).
  revalidateTenantCache(tenant);

  return apiSuccess(brandingPayload(branding));
});
