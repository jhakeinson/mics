import { db, transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { resolveClassificationBasis, restoreResident } from "@/modules/residents";
import { classifyOnBasis } from "@/modules/residents/classification";

import { maySeeMobileNumber, requireResidentRestorer } from "../../authorize";
import { residentPayload, type ResidentPayload } from "../../payload";
import { missingResident } from "../../refusal";

/**
 * Putting an archived resident back into the register (PRD §47, §46, §84;
 * #97).
 *
 * **Its own route on its own permission**, beside the archive rather than a
 * second value posted to it. §21.3 declares `org:resident:archive` and
 * `org:resident:restore` separately, so the two are two authorities and a
 * single endpoint taking a direction would make holding one of them
 * unenforceable without reading the body first. It is emphatically not a
 * `PATCH` that blanks a column either: `updateResidentInput` has no key that
 * reaches §47's columns, and an actor holding only `org:resident:update` is
 * refused here.
 *
 * **No body.** A restore has nothing to be told: the record it names is the
 * only argument, and there is no reason to supply — the archive's reason is
 * what is being undone, and §46's entry carries it as the previous value.
 *
 * Restoring a record that is not archived is `CONFLICT` from the module rather
 * than a `200` over a write that did nothing, which would be the system
 * reporting a restoration that never happened and appending an audit row to say
 * so (§46). §79's three refusals stay one `null` and one `throw`, as everywhere
 * else on this resource.
 *
 * `transactionalDb()`: the three cleared columns, the status and the audit row
 * are one transaction (§84, CODING_STANDARDS 4.2, 4.3).
 */
export const POST = apiRoute(
  async (
    context,
    _request,
    routeContext: RouteContext<"/api/residents/[id]/restore">,
  ) => {
    const scoped = await requireResidentRestorer(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    const resident = await restoreResident(scoped, transactionalDb(), id);

    if (resident === null) {
      throw missingResident(id);
    }

    // Both sections, as the archive is: a restore returns the record to
    // circulation, so it re-enters the registry's lists and every figure
    // counted over them (#113).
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
