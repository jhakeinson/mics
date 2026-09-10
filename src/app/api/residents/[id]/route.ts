import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { AppError } from "@/lib/errors/app-error";
import { findResident, resolveClassificationBasis } from "@/modules/residents";
import { classifyOnBasis } from "@/modules/residents/classification";

import { maySeeMobileNumber, requireResidentReader } from "../authorize";
import { residentPayload, type ResidentPayload } from "../payload";

/**
 * One resident of the tenant's own (PRD §39, §79).
 *
 * This is §79's request, and half the point of the route. An id belonging to
 * another municipality — or to a barangay this actor's scope does not reach —
 * does not meet a check that refuses it by name: the predicate is part of the
 * lookup, so the repository returns nothing, which is what it returns for an
 * id that names no row anywhere. One `null`, one `throw`, one response: the
 * cases cannot differ in status, body or headers because they are not
 * separate cases (§15, CODING_STANDARDS 7.2).
 *
 * The id is parsed as a UUID before it reaches the query. `residents.id` is a
 * `uuid` column, so an unparseable value would otherwise be a driver error and
 * a 500 rather than the contract's answer (CODING_STANDARDS 2.1).
 *
 * §40's classification is derived here, on the way out, from the
 * municipality's own thresholds and today's date — with nothing stored and
 * nothing to recompute (#75). The basis is resolved once per request and
 * applied to the one row this handler answers with; #77's list resolves one
 * the same way and applies it to a page of them, which is why nothing in
 * `residentPayload` or `classifyOnBasis` can reach a database.
 *
 * Two reads, not one, and deliberately not folded together: the thresholds are
 * a bounded pair of `system_settings` rows and the resident is tenant data
 * narrowed by the actor's scope. Joining them would put the tenant's
 * configuration inside a query whose predicate exists to keep rows apart.
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
export const GET = apiRoute(
  async (context, _request, routeContext: RouteContext<"/api/residents/[id]">) => {
    const scoped = await requireResidentReader(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    const resident = await findResident(scoped, db, id);

    if (resident === null) {
      // The detail names the id for the operator; the caller is told only what
      // `NOT_FOUND` says, which is the same thing either way (§85).
      throw new AppError("NOT_FOUND", {
        detail: "No resident with that id is within this actor's scope",
        logFields: { residentId: id },
      });
    }

    // After the refusal, so an id naming nothing costs no settings read.
    const basis = await resolveClassificationBasis(scoped, db);

    return apiSuccess<ResidentPayload>(
      residentPayload(resident, {
        mobileNumberVisible: maySeeMobileNumber(scoped),
        classification: classifyOnBasis(resident.dateOfBirth, basis),
      }),
    );
  },
);
