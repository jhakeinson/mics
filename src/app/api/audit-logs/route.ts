import { z } from "zod";

import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, listAuditLogs } from "@/modules/audit";

import { requireAuditReader } from "./authorize";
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
  const scoped = requireAuditReader(context);

  // Unknown parameters are dropped rather than rejected — zod strips what the
  // schema does not name. A `municipalityId` a caller appends is one of them.
  const page = pageSchema.parse(Object.fromEntries(new URL(request.url).searchParams));
  const entries = await listAuditLogs(scoped, db, page);

  return apiSuccess({
    // The reader's own context, so §73's restriction is decided per request
    // and not once per process (#104).
    entries: entries.map((entry) => auditEntryPayload(entry, scoped)),
    limit: page.limit,
    offset: page.offset,
  });
});
