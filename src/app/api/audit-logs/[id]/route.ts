import { z } from "zod";

import { db } from "@/db/client";
import { requireScopedContext, requireTenantContext } from "@/lib/auth/tenant-context";
import { requirePermission } from "@/lib/authorization/permissions";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { AppError } from "@/lib/errors/app-error";
import { findAuditLog } from "@/modules/audit";

import { auditEntryPayload } from "../payload";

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
    const tenant = requireTenantContext(context);

    // Both halves, in §62's order and CODING_STANDARDS 1.3's pairing: the
    // permission answers *may this actor read audit events at all*, the scope
    // answers *which ones*, and the repository applies the second as a
    // predicate rather than filtering rows after the fact.
    requirePermission(tenant, "org:audit:read");

    const scoped = requireScopedContext(tenant);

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

    return apiSuccess(auditEntryPayload(entry));
  },
);
