import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { platformRoute } from "@/lib/api/platform-route";
import { listPlatformDomains } from "@/modules/domains";
import {
  createMunicipality,
  createMunicipalityInput,
  listMunicipalities,
} from "@/modules/municipalities";

import { domainPayload, municipalityPayload } from "./payload";

/**
 * The platform's municipalities (PRD §57, §62) — the first platform-scoped
 * write surface.
 *
 * Both handlers are `platformRoute`, so §62's pipeline runs in order and the
 * §21.4 permission is declared at the route rather than checked inside it: a
 * request carrying a tenant, and an organization member however privileged, is
 * refused before either handler runs (§21.4, CODING_STANDARDS 1.3, 1.6).
 *
 * The two permissions differ on purpose. Reading the register and adding to it
 * are separate grants in §21.4, and writing them out here is what lets a
 * narrower platform role than today's separate them without a handler
 * changing.
 */
export const GET = platformRoute("municipality.read", async (context) => {
  // Two reads rather than a join: the hostnames belong to the same answer
  // (#31), and a municipality with no domain must still be listed — which is
  // the row an administrator is looking for when they come here to assign one.
  const [municipalities, domains] = await Promise.all([
    listMunicipalities(context, db),
    listPlatformDomains(context, db),
  ]);

  return apiSuccess({
    municipalities: municipalities.map(municipalityPayload),
    domains: domains.map(domainPayload),
  });
});

/**
 * `201` even when the row came back `PROVISIONING`: ADR-0005's failure mode is
 * a municipality that exists and is not finished, not a request that did not
 * happen. The caller is told which by `status`, and the retry route finishes
 * it.
 */
export const POST = platformRoute("municipality.create", async (context, request) => {
  const input = createMunicipalityInput.parse(await readJsonBody(request));
  const municipality = await createMunicipality(context, transactionalDb(), input);

  return apiSuccess(municipalityPayload(municipality), { status: 201 });
});
