import { z } from "zod";

import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { AppError } from "@/lib/errors/app-error";
import { findAuditLog, resolveAuditSubjects } from "@/modules/audit";

import { requireAuditReader } from "../authorize";
import { auditEntryPayload } from "../payload";
import { auditReader } from "../reader";

/**
 * One audit event of the tenant's own (PRD §46).
 *
 * This is §79's request, and the whole point of the route. An id belonging to
 * another municipality does not reach a check that refuses it — the tenant
 * predicate is part of the lookup, so the repository returns nothing, which is
 * what it returns for an id that names no row anywhere. One `null`, one
 * `throw`, one response: the two cases cannot differ in status, body or
 * headers because they are not two cases (§15, CODING_STANDARDS 7.2).
 *
 * The id is parsed as a UUID before it reaches the query. `audit_logs.id` is a
 * `uuid` column, so an unparseable value would otherwise be a driver error and
 * a 500 rather than the contract's answer (CODING_STANDARDS 2.1).
 */
const idSchema = z.uuid();

export const GET = apiRoute(
  async (context, _request, routeContext: RouteContext<"/api/audit-logs/[id]">) => {
    const scoped = requireAuditReader(context);

    const id = idSchema.parse((await routeContext.params).id);
    const entry = await findAuditLog(scoped, db, id);

    if (entry === null) {
      // The detail names the id for the operator; the caller is told only what
      // `NOT_FOUND` says, which is the same thing either way (§85).
      throw new AppError("NOT_FOUND", {
        detail: "No audit event with that id belongs to this municipality",
        logFields: { auditLogId: id },
      });
    }

    // The same resolution the list uses, over a page of one, so the two
    // surfaces cannot name — or link — the same row differently (#106).
    const [subjects, reader] = await Promise.all([
      resolveAuditSubjects(scoped, db, [entry]),
      auditReader(scoped),
    ]);

    return apiSuccess(auditEntryPayload(entry, reader, subjects.get(entry.id) ?? null));
  },
);
