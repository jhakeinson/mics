import { z } from "zod";

import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { platformRoute } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import { hostnameConfig } from "@/lib/tenant/config";
import { assignPlatformSubdomain, assignPlatformSubdomainInput } from "@/modules/domains";

import { domainPayload } from "../../payload";

/**
 * Giving a municipality the URL its staff visit (PRD §8.2, §12, §57).
 *
 * `municipality.update` from §21.4: the municipality already exists and this
 * changes it, and an actor who may not update a municipality may not decide
 * which hostname serves it. `platformRoute` is what enforces it, so an
 * organization member — however privileged inside their own tenant — is
 * refused before the handler runs (§21.4, CODING_STANDARDS 1.3, 1.6).
 *
 * The municipality is named by the path, and the id is parsed as a UUID before
 * it reaches a query, or an unparseable value would be a driver error and a
 * 500 rather than the contract's answer (CODING_STANDARDS 2.1). It is a target
 * and not a tenant: this request is served on the platform's own hostname and
 * carries no tenant at all, which is what `platformRoute` has already checked
 * (CODING_STANDARDS 1.1).
 */
const idSchema = z.uuid();

export const POST = platformRoute(
  "municipality.update",
  async (
    context,
    request,
    routeContext: RouteContext<"/api/municipalities/[id]/domains">,
  ) => {
    const municipalityId = idSchema.parse((await routeContext.params).id);
    const input = assignPlatformSubdomainInput.parse(await readJsonBody(request));

    const domain = await assignPlatformSubdomain(
      context,
      transactionalDb(),
      { ...input, municipalityId },
      // Read here rather than inside the module, so the deployment's root
      // domain arrives as an argument and the assignment stays testable
      // without an environment (ADR-0002).
      hostnameConfig(),
    );

    return apiSuccess(domainPayload(domain), { status: 201 });
  },
);
