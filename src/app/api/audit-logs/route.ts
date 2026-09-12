import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { listAuditLogs, resolveAuditSubjects } from "@/modules/audit";
import { auditTrailQuery } from "@/modules/audit/list-contract";

import { requireAuditReader } from "./authorize";
import { auditEntryPayload, type AuditTrailPayload } from "./payload";
import { auditReader } from "./reader";

/**
 * The tenant's audit trail (PRD §46) — the first tenant-owned read surface,
 * and from #106 the one §46's viewer is made of.
 *
 * It follows §62's pipeline in order, and the order is the guarantee:
 * `apiRoute` has already authenticated the request and resolved the hostname's
 * tenant, this narrows that to a tenant context, authorizes, validates, and
 * only then reads. The read itself carries no municipality id: the repository
 * takes the resolved context and applies the predicate itself (§61,
 * CODING_STANDARDS 1.2), so a `municipalityId` arriving in the query string,
 * the body or an `x-mics-*` header takes no part in the answer (§14, §80).
 *
 * **The paging is the query's and never this handler's** (CODING_STANDARDS
 * 4.7): the window goes to the database, and the count comes back from it, so
 * the rows nobody is entitled to are never fetched to be discarded.
 *
 * **The cost is the page's shape and never its length.** `listAuditLogs`
 * issues two statements — the rows and the count that pages them — and
 * resolves every entry's *actor* inside the first of them (#103).
 * `resolveAuditSubjects` then issues one more per entity type present on the
 * page, at most eleven and usually two or three, so a page of a hundred
 * entries costs what a page of one does. Both resolutions carry the tenant
 * predicate, which is what makes an id naming another municipality's row
 * yield nothing rather than a stranger (§15, §79).
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = requireAuditReader(context);

  // Unknown parameters are dropped rather than rejected — zod strips what the
  // schema does not name. A `municipalityId` a caller appends is one of them.
  // The schema is total, so a hand-edited window yields the first page rather
  // than a 400 (CODING_STANDARDS 2.1); the viewer parses the same one.
  const query = auditTrailQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const page = await listAuditLogs(scoped, db, query);
  const [subjects, reader] = await Promise.all([
    resolveAuditSubjects(scoped, db, page.entries),
    auditReader(scoped),
  ]);

  return apiSuccess<AuditTrailPayload>({
    // This reader, resolved once, so §73's restriction and #106's links are
    // decided per request and not once per process.
    entries: page.entries.map((entry) =>
      auditEntryPayload(entry, reader, subjects.get(entry.id) ?? null),
    ),
    total: page.total,
    limit: page.limit,
    offset: page.offset,
  });
});
