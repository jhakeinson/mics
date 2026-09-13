import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { archiveResident, resolveClassificationBasis } from "@/modules/residents";
import { classifyOnBasis } from "@/modules/residents/classification";
import { archiveResidentInput } from "@/modules/residents/contract";

import { maySeeMobileNumber, requireResidentArchiver } from "../../authorize";
import { residentPayload, type ResidentPayload } from "../../payload";
import { missingResident } from "../../refusal";

/**
 * Taking a resident out of the register (PRD §47, §46, §84; #97).
 *
 * **A `POST` to a named sub-resource and not a `DELETE`**, because nothing is
 * deleted — the row, its resident code and its whole audit trail stay, and
 * only the record's place in circulation changes (CODING_STANDARDS 4.5, §47).
 * Spelling it `DELETE` would describe the operation as the one thing it is
 * defined not to do, and `DELETE` has no body to carry the reason in.
 *
 * **Its own sub-resource rather than a `PATCH` of the status**, which is the
 * same decision `/api/municipalities/[id]/archive` made and it matters more
 * here: §21.3 grants correcting a resident and archiving one separately, so
 * folding the archive into the patch would put a second, weaker road to
 * `deleted_at` behind `org:resident:update`. `updateResidentInput` has no key
 * for the status or for any of §47's columns, so there is no such road.
 *
 * The body is parsed before the transaction opens, so a blank reason is
 * refused with nothing written and nothing to roll back — as §85's
 * `VALIDATION_FAILED`, with the field named, because the browser parses this
 * same schema and answers it against its own input without a round trip
 * (CODING_STANDARDS 2.4, 1.6). It is not a generic 400: an archive without a
 * reason is a form to correct, not a request that made no sense.
 *
 * §79 holds as it does on the read and the patch: an id naming nothing, one in
 * another municipality and one in a barangay out of scope are one `null` from
 * `archiveResident` and one `throw`, so they cannot differ in status, body or
 * headers. A record that is already archived is a different answer — `CONFLICT`
 * from the module — and it may be, because this caller can read the record.
 *
 * `transactionalDb()` rather than the pooled client: the four columns and their
 * audit row share one transaction, which the `neon-http` driver cannot open
 * (§84, CODING_STANDARDS 4.2, 4.3).
 */
export const POST = apiRoute(
  async (
    context,
    request,
    routeContext: RouteContext<"/api/residents/[id]/archive">,
  ) => {
    const scoped = await requireResidentArchiver(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    const input = archiveResidentInput.parse(await readJsonBody(request));

    const resident = await archiveResident(scoped, transactionalDb(), id, input);

    if (resident === null) {
      throw missingResident(id);
    }

    // After the transaction, as the patch does. The `residents` section plus
    // ADR-0004's tenant-wide tag, so the registry's lists and counts stop
    // including the record and the record's own page shows that it is archived.
    //
    // `dashboard` for the same reason: archiving takes the record out of
    // circulation, which is the predicate every figure is counted over (#113).
    revalidateTenantCache(scoped, ["residents", "dashboard"]);

    const basis = await resolveClassificationBasis(scoped, db);

    return apiSuccess<ResidentPayload>(
      residentPayload(resident, {
        mobileNumberVisible: maySeeMobileNumber(scoped),
        classification: classifyOnBasis(resident.dateOfBirth, basis),
      }),
    );
  },
);
