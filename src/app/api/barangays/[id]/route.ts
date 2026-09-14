import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { updateBarangay } from "@/modules/barangays";
import { updateBarangayInput } from "@/modules/barangays/contract";

import { requireBarangayEditor } from "../authorize";
import { barangayPayload, type BarangayPayload } from "../payload";

/**
 * Correcting one barangay's details and contact information, without needing
 * support (PRD §55, §21.3's `org:barangay:update`; #57).
 *
 * `PATCH` rather than `PUT`, because the contract is a patch: §46 stores what
 * changed, and a caller that sends only the fields it edited says so at the
 * transport as well as in the body.
 *
 * The id is in the path and the municipality is not. The repository narrows
 * every write by the resolved tenant as well as by the id
 * (CODING_STANDARDS 1.1, 1.2), so an id belonging to another municipality's
 * barangay matches no row and is refused exactly as an id naming nothing is —
 * the refusal does not confirm that the row exists elsewhere (§15,
 * CODING_STANDARDS 7.2).
 */
export const PATCH = apiRoute(
  async (
    context,
    request,
    routeContext: RouteContext<"/api/barangays/[id]">,
  ) => {
    const tenant = requireBarangayEditor(context);
    const id = await uuidRouteParam(routeContext.params, "id");
    const patch = updateBarangayInput.parse(await readJsonBody(request));
    const barangay = await updateBarangay(tenant, transactionalDb(), id, patch);

    // `dashboard` because §48's population-by-barangay chart labels each bar
    // with the barangay's name, so a rename is a stale label (#118).
    revalidateTenantCache(tenant, ["dashboard"]);

    return apiSuccess<BarangayPayload>(barangayPayload(barangay));
  },
);
