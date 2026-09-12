import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { listBarangays } from "@/modules/barangays";
import { listAuditActors, listAuditLogs, resolveAuditSubjects } from "@/modules/audit";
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
 *
 * **§46's filters are the same rule again** (#107). Every one of them is a
 * parameter of the same contract and a `where` condition in the repository, so
 * this handler gained no predicate of its own — and none can widen the row set,
 * because `actorScoped` applies the tenant and the actor's barangay before
 * them. The barangay *filter* in particular is not a barangay *scope*: a
 * barangay-scoped reader who names another unit is answered with no entries,
 * which the repository decides and this handler does not ask about (§22.1,
 * §61).
 *
 * **The two filter rosters run concurrently with the page**, and each is
 * answered by this endpoint rather than left to the screen to fetch. The
 * actors come from the trail itself and are scoped exactly as the entries are
 * (`listAuditActors` argues why not from the users mirror); the barangays are
 * §55's roster and are read only for a municipality-wide reader, because a
 * reader whose scope is one barangay is offered no selector.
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
  const municipalityWide = scoped.scope.kind === "MUNICIPALITY";
  const [page, actors, barangays] = await Promise.all([
    listAuditLogs(scoped, db, query),
    listAuditActors(scoped, db),
    // Only for the reader who is offered the selector. A barangay-scoped
    // reader has one legal unit and is shown no control, so reading the roster
    // for them would be a query answering a question nobody asked.
    municipalityWide ? listBarangays(scoped, db) : [],
  ]);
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
    actors,
    // Narrowed to the two columns the filter needs. §51's roster carries a
    // barangay's PSGC code, its address and its contact details, and none of
    // them belong in the answer to "which units may I narrow to" (§73).
    barangays: barangays.map((barangay) => ({ id: barangay.id, name: barangay.name })),
  });
});
