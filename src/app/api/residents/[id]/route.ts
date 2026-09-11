import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import {
  editResident,
  findResidentOrSurvivor,
  resolveClassificationBasis,
} from "@/modules/residents";
import { classifyOnBasis } from "@/modules/residents/classification";
import { updateResidentInput } from "@/modules/residents/contract";

import {
  maySeeMobileNumber,
  requireResidentEditor,
  requireResidentReader,
} from "../authorize";
import { residentPayload, type ResidentPayload } from "../payload";
import { missingResident } from "../refusal";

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
 * **A merged id resolves rather than refusing, and that is the contract**
 * (#96, ADR-0006). §44's merge withdraws the absorbed record from every list,
 * count, search and report but keeps the row whole and pointing at the
 * survivor, so an old resident code on a form or a bookmark from last year
 * still names a real person — and answering `NOT_FOUND` for it would be the
 * registry losing history when it tidies itself. `findResidentOrSurvivor`
 * follows the pointer, through a chain of merges if there has been more than
 * one, and every hop is the same scoped read: the survivor of a cross-barangay
 * merge may be a record this caller may not see, and that is the one `null`
 * they get — the same `null` an id naming nothing gets, which is what §79 asks.
 *
 * The answer's own `id` is how a caller tells that it followed anything. There
 * is no redirect and no flag: the record *is* the answer, and §85's status
 * codes have no way to say "here is a different resident" that a `fetch` would
 * not swallow. The resident's page compares the two ids and redirects the
 * browser, which is where a redirect belongs.
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
export const GET = apiRoute(
  async (context, _request, routeContext: RouteContext<"/api/residents/[id]">) => {
    const scoped = await requireResidentReader(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    const resident = await findResidentOrSurvivor(scoped, db, id);

    if (resident === null) {
      throw missingResident(id);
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
 * §79 holds here the way it holds above: the three refusals are one `null`
 * from `editResident` and one `throw`, so they cannot differ in status, body
 * or headers — and they are the `GET`'s own refusal, which is what keeps "not
 * readable" and "not updatable" from telling a caller different things about
 * the same id.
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
      throw missingResident(id);
    }

    // After the transaction, for the reason `POST /api/residents` gives. The
    // `residents` section plus ADR-0004's tenant-wide tag, so the resident's
    // own page and #77's registry come back with the correction rather than
    // the row it replaced.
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
