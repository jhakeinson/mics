import { db } from "@/db/client";
import { platformRoute } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import {
  listPlatformAuditActors,
  listPlatformAuditLogs,
  resolvePlatformAuditSubjects,
} from "@/modules/audit";
import { auditTrailQuery } from "@/modules/audit/list-contract";

import type { AuditTrailPayload } from "../../audit-logs/payload";
import { platformAuditEntryPayload } from "./payload";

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
  const [page, actors] = await Promise.all([
    listPlatformAuditLogs(context, db, query),
    listPlatformAuditActors(context, db),
  ]);
  const subjects = await resolvePlatformAuditSubjects(context, db, page.entries);

  return apiSuccess<AuditTrailPayload>({
    entries: page.entries.map((entry) =>
      platformAuditEntryPayload(entry, subjects.get(entry.id) ?? null),
    ),
    total: page.total,
    limit: page.limit,
    offset: page.offset,
    // Roles and never people: every entry here is actor-less by construction
    // (`listPlatformAuditActors`).
    actors,
    /*
      Empty, and structurally so rather than because this viewer declines to
      offer the control. A platform entry belongs to no municipality, so it has
      no barangay either — §55's roster is a tenant's and there is no tenant
      here to read one from. The selector is absent for the same reason it is
      absent for a barangay-scoped reader: there is nothing to choose between.
    */
    barangays: [],
  });
});
