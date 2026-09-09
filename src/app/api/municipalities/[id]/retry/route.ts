import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { platformRoute } from "@/lib/api/platform-route";
import { retryMunicipalityProvisioning } from "@/modules/municipalities";

import { municipalityPayload } from "../../payload";
import { municipalityRouteId } from "../../route-id";

/**
 * Finishing a municipality that stopped at `PROVISIONING` (ADR-0005, §57).
 *
 * `municipality.create` rather than `municipality.update`: this completes the
 * creation §21.4 granted, and it can create the Clerk organization the first
 * attempt did not. An actor who may not create a municipality may not conjure
 * one this way either.
 */
export const POST = platformRoute(
  "municipality.create",
  async (context, _request, routeContext: RouteContext<"/api/municipalities/[id]/retry">) => {
    const id = await municipalityRouteId(routeContext.params);
    const municipality = await retryMunicipalityProvisioning(context, transactionalDb(), id);

    return apiSuccess(municipalityPayload(municipality));
  },
);
