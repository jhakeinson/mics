import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { platformRoute } from "@/lib/api/platform-route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { apiSuccess } from "@/lib/api/response";
import { updateMunicipality, updateMunicipalityInput } from "@/modules/municipalities";

import { municipalityPayload } from "../payload";

/**
 * Correcting a municipality's details (PRD §57, ticket #30).
 *
 * `PATCH` rather than `PUT`, because the contract is a patch: §46 stores what
 * changed, and a caller that sends only the fields it edited says so at the
 * transport as well as in the body.
 *
 * `municipality.update` is declared here rather than checked inside the
 * handler, so an organization member — however privileged — is refused by
 * `platformRoute` before the body is even read (§21.4, CODING_STANDARDS 1.3,
 * 1.6).
 */
export const PATCH = platformRoute(
  "municipality.update",
  async (context, request, routeContext: RouteContext<"/api/municipalities/[id]">) => {
    const id = await uuidRouteParam(routeContext.params, "id");
    const patch = updateMunicipalityInput.parse(await readJsonBody(request));
    const municipality = await updateMunicipality(context, transactionalDb(), id, patch);

    return apiSuccess(municipalityPayload(municipality));
  },
);
