import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { AppError } from "@/lib/errors/app-error";
import { findResident } from "@/modules/residents";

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

    return apiSuccess<ResidentPayload>(
      residentPayload(resident, {
        mobileNumberVisible: maySeeMobileNumber(scoped),
      }),
    );
  },
);
