import { z } from "zod";

import { db } from "@/db/client";
import { requireScopedContext, requireTenantContext } from "@/lib/auth/tenant-context";
import { requirePermission } from "@/lib/authorization/permissions";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, listAuditLogs } from "@/modules/audit";

import { auditEntryPayload } from "./payload";

/**
 * The tenant's audit trail (PRD §46) — the first tenant-owned read surface.
 *
 * It follows §62's pipeline in order, and the order is the guarantee:
 * `apiRoute` has already authenticated the request and resolved the hostname's
 * tenant, this narrows that to a tenant context, authorizes, validates, and
 * only then reads. The read itself carries no municipality id: the repository
 * takes the resolved context and applies the predicate itself (§61,
 * CODING_STANDARDS 1.2), so a `municipalityId` arriving in the query string,
 * the body or an `x-mics-*` header takes no part in the answer (§14, §80).
 */
const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0),
});

export const GET = apiRoute(async (context, request) => {
  const tenant = requireTenantContext(context);

  // Both halves, in §62's order and CODING_STANDARDS 1.3's pairing: the
  // permission answers *may this actor read audit events at all*, the scope
  // answers *which ones*, and the repository applies the second as a predicate
  // rather than filtering rows after the fact.
  requirePermission(tenant, "org:audit:read");

  const scoped = requireScopedContext(tenant);

  // Unknown parameters are dropped rather than rejected — zod strips what the
  // schema does not name. A `municipalityId` a caller appends is one of them.
  const page = pageSchema.parse(Object.fromEntries(new URL(request.url).searchParams));
  const entries = await listAuditLogs(scoped, db, page);

  return apiSuccess({
    entries: entries.map(auditEntryPayload),
    limit: page.limit,
    offset: page.offset,
  });
});
