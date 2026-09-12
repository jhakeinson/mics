import { db } from "@/db/client";
import { platformRoute } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import { platformPermissionsOf } from "@/lib/auth/platform";
import { listPlatformAuditLogs, resolvePlatformAuditSubjects } from "@/modules/audit";
import { auditTrailQuery } from "@/modules/audit/list-contract";

import type { AuditTrailPayload } from "../../audit-logs/payload";
import { platformAuditEntryPayload } from "./payload";

/**
 * The §21.4 grants a caller who reaches the handler below holds.
 *
 * `true` is the one fact this handler may assume about its actor, and it is not
 * an assumption: `platformRoute` re-read the `super_admin` grant from Clerk on
 * this very call and refused everyone else before the handler ran (§21.1). What
 * that grant *contains* is then read from `platformPermissionsOf` rather than
 * listed here, which is the part that matters — §21.4's grant is all-or-nothing
 * today, and the day a narrower platform role exists, that one function narrows
 * these links without a line changing here.
 *
 * Built at module scope because it depends on nothing about the request, unlike
 * `auditReader` on the tenant side: §33's capabilities are evaluated per reader
 * and per role (§27), and there are none here to evaluate.
 */
const reader = { permissions: new Set(platformPermissionsOf(true)) };

/**
 * The platform's audit trail: §46's entries that belong to no municipality
 * (PRD §37, §46, §21.4, §82; #108).
 *
 * `platform.audit.read`, declared at the route, which is the second acceptance
 * criterion in its entirety and is not checked anywhere below. `platformRoute`
 * refuses an organization member *before* the handler runs — a municipal
 * administrator included, however privileged the membership and whichever
 * municipality's hostname they are on — because a request that arrived carrying
 * a tenant is `TENANT_SCOPED` and never reaches the grant (§21.4). Both
 * refusals answer the one `FORBIDDEN`, so the response cannot be read as *why*
 * and does not vary with the municipality the caller is in: the reason is for
 * the log, not for the caller (§15, CODING_STANDARDS 7.2).
 *
 * This is not the tenant-facing `/api/audit-logs`, and neither is a way to read
 * the other's rows. That one narrows `audit_logs` by `actorScoped`, which
 * compares `municipality_id` to the hostname's tenant; this one selects the rows
 * where there is none. The two predicates partition the table, so a platform
 * entry is in no tenant's viewer and a §52 delegated flag change — filed against
 * the municipality it is about — is in that municipality's and not in this
 * (`listPlatformAuditLogs` argues both).
 *
 * **The paging is the query's and never this handler's** (CODING_STANDARDS 4.7),
 * through the same `auditTrailQuery` the municipality's viewer parses: the
 * window goes to the database and the count comes back from it, and a filter
 * added to that contract narrows both trails by being declared rather than by
 * being reimplemented here.
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
export const GET = platformRoute("platform.audit.read", async (context, request) => {
  // Unknown parameters are dropped rather than rejected — zod strips what the
  // schema does not name, and a `municipalityId` a caller appends is one of
  // them. The schema is total, so a hand-edited window yields the first page
  // rather than a 400 (CODING_STANDARDS 2.1); the viewer parses the same one.
  const query = auditTrailQuery.parse(Object.fromEntries(new URL(request.url).searchParams));
  const page = await listPlatformAuditLogs(context, db, query);
  const subjects = await resolvePlatformAuditSubjects(context, db, page.entries);

  return apiSuccess<AuditTrailPayload>({
    entries: page.entries.map((entry) =>
      platformAuditEntryPayload(entry, reader, subjects.get(entry.id) ?? null),
    ),
    total: page.total,
    limit: page.limit,
    offset: page.offset,
  });
});
