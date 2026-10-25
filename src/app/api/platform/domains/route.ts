import { db } from "@/db/client";
import { platformRoute } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import { listDomainRegister } from "@/modules/domains";

import { domainRegisterEntryPayload, type DomainRegisterPayload } from "./payload";

/**
 * The platform's domain register: every municipality's hostnames and where
 * each is in §87's lifecycle (PRD §12, §57, §87; ticket #142, criterion 7).
 *
 * `municipality.read`, declared at the route — the grant that already reads
 * `/api/municipalities`, whose answer carries the same hostnames in less
 * detail. A municipality's addresses are a fact about the municipality, and a
 * separate `platform.domain.read` would be a second grant that every holder of
 * the first must also hold for the register to be coherent.
 *
 * `platformRoute` refuses an organization member *before* the handler runs —
 * a municipal administrator holding every `org:domain:*` key included, on any
 * hostname — because a request that arrived carrying a tenant is
 * `TENANT_SCOPED` and never reaches the grant (§21.4). That administrator's
 * own domains are `/api/domains`, which answers for their tenant only.
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
export const GET = platformRoute("municipality.read", async (context) => {
  const domains = await listDomainRegister(context, db);

  return apiSuccess<DomainRegisterPayload>(domains.map(domainRegisterEntryPayload));
});
