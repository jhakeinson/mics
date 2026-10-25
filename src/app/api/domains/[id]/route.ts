import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { removeDomain } from "@/modules/domains";

import { requireDomainRemover } from "../authorize";
import { dnsTargets, domainPayload, type DomainPayload } from "../payload";
import { domainReleaser } from "../provider";
import { missingDomain } from "../refusal";

/**
 * Retiring one of the municipality's addresses (PRD §12, §87; ticket #141,
 * stories 9–12).
 *
 * **`DELETE`, and it deletes nothing.** The verb describes what the caller is
 * asking for — this address should stop being one of ours — and the row it
 * names survives with its whole audit history (criterion 10). That is the same
 * distinction `/api/residents/[id]/archive` draws and the same one
 * CODING_STANDARDS 4.5 makes: a municipality removing a hostname is recording a
 * decision, not erasing it. The method is `DELETE` rather than a `POST` to a
 * `/remove` sub-resource because, unlike a promotion, the operation genuinely
 * is "make this resource go away" from the caller's side, and there is no
 * second row involved for the URL to have to be honest about.
 *
 * It returns the removed row rather than `204`. The administrator's screen has
 * to show the address as retired — `removedAt`, `isActive: false`,
 * `isPrimary: false` — and a no-content answer would make it re-read the list
 * to find out what it had just done.
 *
 * **The provider boundary is resolved here** (ADR-0002), beside the registrar
 * the verify route resolves, and handed in. That is what lets
 * `tests/integration/domain-removal.test.ts` drive a release, a refusal and an
 * outage without a Vercel account — and, more to the point, what lets it assert
 * criterion 8's *ordering*: the releaser it passes in reads the row and finds it
 * already deactivated and committed.
 *
 * `transactionalDb()` rather than the pooled client: the deactivation and its
 * audit entry commit together (§84, CODING_STANDARDS 4.2, 4.3), which the
 * default `neon-http` driver cannot do at all.
 */
export const DELETE = apiRoute(
  async (context, _request, routeContext: RouteContext<"/api/domains/[id]">) => {
    const tenant = requireDomainRemover(context);
    const id = await uuidRouteParam(routeContext.params, "id");

    const removed = await removeDomain(tenant, transactionalDb(), id, {
      release: await domainReleaser(),
    });

    if (removed === null) {
      // An id that exists nowhere, one belonging to another municipality, one
      // naming a platform subdomain, and one already removed — the same neutral
      // refusal (§15, CODING_STANDARDS 7.2).
      throw missingDomain(id);
    }

    // After the transaction, never before. The removal has already committed by
    // the time `removeDomain` returns — criterion 8's ordering — so this is
    // flushing for a write that is certainly there. Tenant-wide, because what
    // changed is where the whole tenant is served (ADR-0004).
    revalidateTenantCache(tenant);

    return apiSuccess<DomainPayload>(domainPayload(removed, dnsTargets()));
  },
);
