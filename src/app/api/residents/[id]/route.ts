import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { AppError } from "@/lib/errors/app-error";
import { editResident, findResident, resolveClassificationBasis } from "@/modules/residents";
import { classifyOnBasis } from "@/modules/residents/classification";
import { updateResidentInput } from "@/modules/residents/contract";

import {
  maySeeMobileNumber,
  requireResidentEditor,
  requireResidentReader,
} from "../authorize";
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

/**
 * Correcting one (PRD §39, §46, §79, §84; #74) — a patch, in the same
 * pipeline and behind the same three checks the read is (ADR-0001).
 *
 * `PATCH` rather than `PUT`, because the semantics are the acceptance
 * criterion: a field the caller did not send is unchanged rather than cleared.
 * A `PUT` would mean the opposite, and a form that had lost a field to a
 * failed render would silently blank a column with it.
 *
 * The body is parsed before the transaction opens, so a malformed one — or an
 * empty patch, which the contract refuses — is answered with nothing written
 * and nothing to roll back (CODING_STANDARDS 2.4). A field-level refusal
 * reaches the form as a message against the offending input, with everything
 * else still typed, because the browser parsed this same schema (§85).
 *
 * There is no municipality and no barangay in this request either: the
 * contract has no field for one, the record's own barangay is not something a
 * patch can name, and `resident_code` is immutable after allocation
 * (ADR-0003). The only identifier is the resident id in the path, and the
 * repository's scope predicate is what decides whether it names a row this
 * actor may touch (§14, §22.1, §61, CODING_STANDARDS 1.1, 1.2).
 *
 * An id from another municipality, one from a barangay out of scope, and one
 * that names nothing are one `null` from `editResident` and one `throw` here
 * — the same code path, and therefore the same status, body and headers
 * (§15, §79, CODING_STANDARDS 7.2). It is the same refusal the `GET` above
 * gives, which is what keeps "not readable" and "not updatable" from telling
 * a caller different things about the same id.
 *
 * `transactionalDb()` rather than the pooled client: the update and its audit
 * row share one transaction, which the `neon-http` driver cannot open (§84,
 * CODING_STANDARDS 4.2, 4.3).
 */
export const PATCH = apiRoute(
  async (context, request, routeContext: RouteContext<"/api/residents/[id]">) => {
    const scoped = await requireResidentEditor(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    const patch = updateResidentInput.parse(await readJsonBody(request));

    const resident = await editResident(scoped, transactionalDb(), id, patch);

    if (resident === null) {
      throw new AppError("NOT_FOUND", {
        detail: "No resident with that id is within this actor's scope",
        logFields: { residentId: id },
      });
    }

    // After the transaction, not before: a rollback must leave the cached
    // reads describing the rows that are actually there. The `residents`
    // section plus the tenant-wide tag ADR-0004 always flushes, so the
    // resident's own page and #77's registry come back with the correction
    // rather than the row it replaced.
    revalidateTenantCache(scoped, ["residents"]);

    // Derived after the write, so the reading the caller is handed belongs to
    // the record as it now is — a corrected date of birth changes §40's
    // answer, and returning the pre-edit classification beside the post-edit
    // date would be the page's two halves disagreeing (#75).
    const basis = await resolveClassificationBasis(scoped, db);

    return apiSuccess<ResidentPayload>(
      residentPayload(resident, {
        // The editor holds `org:resident:update`, which is the grant the
        // number travels on — so this is always true today. Asked anyway
        // rather than assumed, because the matrix is reconciled configuration
        // and this is the surface that must not leak (§21.3, ADR-0014).
        mobileNumberVisible: maySeeMobileNumber(scoped),
        classification: classifyOnBasis(resident.dateOfBirth, basis),
      }),
    );
  },
);
