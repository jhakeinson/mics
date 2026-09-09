import { transactionalDb } from "@/db/client";
import { platformRoute } from "@/lib/api/platform-route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { apiSuccess } from "@/lib/api/response";
import { archiveMunicipality } from "@/modules/municipalities";

import { municipalityPayload } from "../../payload";

/**
 * Withdrawing a municipality (PRD §57, `municipality.archive` in §21.4).
 *
 * A `POST` to a named sub-resource and not a `DELETE`, because nothing is
 * deleted: the row and everything belonging to it stay, and only the tenant's
 * reachability changes (CODING_STANDARDS 4.5, §47). Spelling it `DELETE` would
 * describe the operation as the one thing it is defined not to do.
 *
 * Its own permission, beside `municipality.update` on the route above:
 * §21.4 grants correcting a municipality and withdrawing one separately, and a
 * narrower platform role than today's would be able to hold one without the
 * other without either handler changing.
 */
export const POST = platformRoute(
  "municipality.archive",
  async (context, _request, routeContext: RouteContext<"/api/municipalities/[id]/archive">) => {
    const id = await uuidRouteParam(routeContext.params, "id");
    const municipality = await archiveMunicipality(context, transactionalDb(), id);

    return apiSuccess(municipalityPayload(municipality));
  },
);
