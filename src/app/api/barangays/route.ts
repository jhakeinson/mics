import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { createBarangay, listBarangays } from "@/modules/barangays";
import { createBarangayInput } from "@/modules/barangays/contract";

import { requireBarangayCreator, requireBarangayReader } from "./authorize";
import {
  barangayPayload,
  type BarangayListPayload,
  type BarangayPayload,
} from "./payload";

/**
 * The municipality's barangays (PRD §55, §62) — read and added to through the
 * same pipeline every other tenant surface uses (ADR-0001).
 *
 * There is no municipality id in the path, the query string or the body. The
 * rows this answers with and the row it writes belong to the hostname-resolved
 * tenant, and the repository applies that predicate itself (§61,
 * CODING_STANDARDS 1.1, 1.2), so a `municipalityId` arriving anywhere in the
 * request takes no part in either (§14, §80). An administrator trying to reach
 * another municipality's barangays does not meet a check that refuses them by
 * name: they are simply served their own, and on the other tenant's hostname
 * they meet the same `NOT_FOUND` a hostname belonging to nobody gets (§15,
 * CODING_STANDARDS 7.2).
 *
 * `org:barangay:read` and `org:barangay:create` are separate grants in §21.3
 * and are checked separately here, so a role that may see the roster without
 * adding to it needs no handler change.
 */

/** The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3). */
export const GET = apiRoute(async (context) => {
  const tenant = requireBarangayReader(context);
  const barangays = await listBarangays(tenant, db);

  return apiSuccess<BarangayListPayload>({
    barangays: barangays.map(barangayPayload),
  });
});

/**
 * `201`, and `transactionalDb()` rather than the pooled client: the row and its
 * audit row share one transaction, which the `neon-http` driver cannot open
 * (§84, CODING_STANDARDS 4.2, 4.3).
 *
 * A name this municipality already uses is refused as a field-level validation
 * answer against `name` — the constraint is `UNIQUE(municipality_id, name)`, so
 * the same name in another municipality is not this municipality's business
 * (§60, §85). The refusal comes from the constraint inside the transaction
 * rather than from a read-then-write, which would have a race between the two.
 */
export const POST = apiRoute(async (context, request) => {
  const tenant = requireBarangayCreator(context);

  // Parsed before the transaction opens, so a malformed body is refused with
  // nothing written and nothing to roll back (CODING_STANDARDS 2.4).
  const input = createBarangayInput.parse(await readJsonBody(request));
  const barangay = await createBarangay(tenant, transactionalDb(), input);

  // After the transaction, not before: a rollback must leave the cached reads
  // describing the rows that are actually there. The tenant-wide flush as well
  // as the section, because the roster is not one of ADR-0004's declared
  // sections and a barangay is named by screens beyond this one — and
  // `dashboard` because §48 counts the active barangays and charts the
  // population of every one of them, so a barangay created here is a figure
  // and a bar at zero (#118).
  revalidateTenantCache(tenant, ["dashboard"]);

  return apiSuccess<BarangayPayload>(barangayPayload(barangay), {
    status: 201,
  });
});
