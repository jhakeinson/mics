import { z } from "zod";

import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { platformRoute } from "@/lib/api/platform-route";
import { retryMunicipalityProvisioning } from "@/modules/municipalities";

import { municipalityPayload } from "../../payload";

/**
 * Finishing a municipality that stopped at `PROVISIONING` (ADR-0005, §57).
 *
 * `municipality.create` rather than `municipality.update`: this completes the
 * creation §21.4 granted, and it can create the Clerk organization the first
 * attempt did not. An actor who may not create a municipality may not conjure
 * one this way either.
 *
 * The id is parsed as a UUID before it reaches the query, or an unparseable
 * value would be a driver error and a 500 rather than the contract's answer
 * (CODING_STANDARDS 2.1).
 */
const idSchema = z.uuid();

export const POST = platformRoute(
  "municipality.create",
  async (context, _request, routeContext: RouteContext<"/api/municipalities/[id]/retry">) => {
    const id = idSchema.parse((await routeContext.params).id);
    const municipality = await retryMunicipalityProvisioning(context, transactionalDb(), id);

    return apiSuccess(municipalityPayload(municipality));
  },
);
