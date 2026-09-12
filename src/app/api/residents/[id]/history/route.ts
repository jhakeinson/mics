import { z } from "zod";

import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  listEntityAuditLogs,
  resolveAuditSubjects,
} from "@/modules/audit";
import { findResidentOrSurvivor, RESIDENT_ENTITY_TYPE } from "@/modules/residents";

// The audit trail's own serialiser, imported rather than reimplemented: it is
// where §73's restriction is applied and where #104's labelling happens, and a
// second copy would be a second answer about the same row.
import { auditEntryPayload } from "@/app/api/audit-logs/payload";
import { auditReader } from "@/app/api/audit-logs/reader";

import { requireResidentHistoryReader } from "../../authorize";
import { missingResident } from "../../refusal";
import type { ResidentHistoryPayload } from "./payload";

/**
 * One resident's change history (PRD §46, §79, §83; #105).
 *
 * The question §46 exists to answer, asked about the record it is about: who
 * changed this resident's birth date, and what was it before. Every mutation
 * that named this record — §39's registration, every correction, §47's archive
 * and restore, and §53's merge, which is recorded against the survivor because
 * the survivor is the code still in circulation.
 *
 * **`org:audit:read`, not `org:resident:read` alone**, and the asymmetry is the
 * point: a barangay employee holds the second and not the first, so they are
 * refused here while still reading the record itself. Both are required —
 * `requireResidentHistoryReader` argues why.
 *
 * **The 404 is the subtle part, and it is one `null`** (§15, §79,
 * CODING_STANDARDS 7.2). Three populations answer identically: an id that names
 * no resident anywhere, one naming another municipality's, and one naming a
 * barangay this actor's scope does not reach. They are not three cases — the
 * scope predicate is part of `findResidentOrSurvivor`'s lookup, so the second
 * and third never return a row to be refused afterwards — and they share
 * `missingResident`, the same refusal the record's own four handlers throw, so
 * the history and the record cannot tell a prober different things about the
 * same id.
 *
 * **That the subject is looked up first is the scope boundary, not a
 * convenience.** `listEntityAuditLogs` applies the tenant predicate and the
 * entity, and deliberately *not* the actor's barangay — CODING_STANDARDS 1.2's
 * one documented exception, argued at that function. It is safe here and only
 * here because this resolution runs **ahead of** the history read: a record
 * outside this actor's scope is `null` from `findResidentOrSurvivor` and never
 * becomes an entity id at all. So the order of these two statements is
 * load-bearing, and the second must never be moved above the first or made
 * concurrent with it.
 *
 * What the lookup adds beyond that is §79's shape: "nothing to show" and "not
 * yours to ask about" are answered the same way, rather than the first being a
 * 200 with an empty list a prober could tell from a populated one.
 *
 * **And the reader sees the whole of that record's history once admitted** —
 * including §53's cross-barangay merge, which is filed under the municipality
 * and under neither unit. A barangay administrator reading their own
 * resident's history is told that another person's record was absorbed into
 * it, which is the question §46 exists to answer and the reader it was written
 * for. #104 still redacts the diff by reader, so nothing on that entry is
 * disclosed that this one was not already entitled to.
 *
 * **A merged-away id answers with the survivor's history**, which is
 * `findResidentOrSurvivor`'s answer followed to its conclusion (#96, ADR-0006).
 * §53 keeps the withdrawn row whole and pointing at the record that absorbed
 * it, `/api/residents/[id]` already resolves the pointer, and the record's page
 * redirects the browser there — so a history keyed on the id in the address
 * would be the one surface on which an old resident code still meant the
 * withdrawn record. The entity queried is `resident.id` off the resolved
 * record and never the path parameter. The absorbed record's own entries stay
 * where they were written, under its id, and are reachable through the
 * municipality-wide viewer.
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
/**
 * §82's window, in the shape `/api/audit-logs` parses it.
 *
 * The same two lines, deliberately not extracted into a schema the two routes
 * share. The bound is `MAX_PAGE_SIZE`, which *is* shared and is where a change
 * to §82's ceiling lands; what is duplicated is the reading of a query string,
 * and factoring it out would mean editing `/api/audit-logs`'s handler — which
 * belongs to the municipality-wide viewer landing in the same wave (#106) and
 * is being rewritten there. One schema for both is the right end state and is
 * that ticket's to make, with both callers in front of it.
 */
const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0),
});

export const GET = apiRoute(
  async (context, request, routeContext: RouteContext<"/api/residents/[id]/history">) => {
    const scoped = await requireResidentHistoryReader(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    // Unknown parameters are dropped rather than rejected — zod strips what the
    // schema does not name. A `municipalityId` a caller appends is one of them.
    const page = pageSchema.parse(Object.fromEntries(new URL(request.url).searchParams));

    const resident = await findResidentOrSurvivor(scoped, db, id);

    if (resident === null) {
      throw missingResident(id);
    }

    const history = await listEntityAuditLogs(
      scoped,
      db,
      { entityType: RESIDENT_ENTITY_TYPE, entityId: resident.id },
      page,
    );
    const [subjects, reader] = await Promise.all([
      // The trail's own resolver rather than the resident this handler is
      // already holding. Every entry on this page names the same record, so
      // the lookup is one query and not one per row — but naming it here from
      // `resident` would be a second answer to "what is this subject called",
      // and the day §39 gains a suffix the viewer and this page would disagree
      // about the same person (#106).
      resolveAuditSubjects(scoped, db, history.entries),
      auditReader(scoped),
    ]);

    return apiSuccess<ResidentHistoryPayload>({
      // This reader, resolved once, so §73's restriction and #106's links are
      // decided per request and not once per process (#104, #106).
      entries: history.entries.map((entry) =>
        auditEntryPayload(entry, reader, subjects.get(entry.id) ?? null),
      ),
      total: history.total,
      limit: history.limit,
      offset: history.offset,
    });
  },
);
