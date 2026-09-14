import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { setBarangayActivation } from "@/modules/barangays";
import { barangayStatusInput } from "@/modules/barangays/contract";

import { requireBarangayEditor } from "../../authorize";
import { barangayPayload, type BarangayPayload } from "../../payload";

/**
 * Whether a barangay accepts new records (PRD §55, §47; #57).
 *
 * A `PUT` of the status to a named sub-resource, and not a `DELETE`: nothing is
 * deleted. The row stays, every record already attributed to the barangay stays,
 * and Phase 6's residents will keep pointing at a unit that no longer accepts
 * new ones (CODING_STANDARDS 4.5). Spelling it `DELETE` would describe the
 * operation as the one thing it is defined not to do.
 *
 * One route for both directions, because it is one decision with two values —
 * a `/deactivate` beside a `/reactivate` would be two homes for it, and the
 * reversibility §47 asks for would live in whichever was remembered. The trail
 * still tells them apart: the module writes `barangay.deactivated` or
 * `barangay.reactivated` from the state requested (§37).
 *
 * `org:barangay:update`, shared with the details edit above: §21.3 declares no
 * separate grant, because this is a status change and not a removal.
 */
export const PUT = apiRoute(
  async (
    context,
    request,
    routeContext: RouteContext<"/api/barangays/[id]/status">,
  ) => {
    const tenant = requireBarangayEditor(context);
    const id = await uuidRouteParam(routeContext.params, "id");
    const { status } = barangayStatusInput.parse(await readJsonBody(request));
    const barangay = await setBarangayActivation(
      tenant,
      transactionalDb(),
      id,
      status,
    );

    // `dashboard` because §48's coverage figure counts the *active* barangays,
    // so this write moves it by definition (#118).
    revalidateTenantCache(tenant, ["dashboard"]);

    return apiSuccess<BarangayPayload>(barangayPayload(barangay));
  },
);
