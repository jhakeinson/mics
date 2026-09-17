import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { promoteDomainToPrimary } from "@/modules/domains";

import { requireDomainPromoter } from "../../authorize";
import { dnsTargets, domainPayload, type DomainPayload } from "../../payload";
import { missingDomain } from "../../refusal";

/**
 * Naming one hostname the municipality's canonical address (PRD §12; ticket
 * #141, stories 6–8).
 *
 * **A `POST` to a named sub-resource**, the shape `/api/domains/[id]/verify`
 * and `/api/residents/[id]/archive` already use. `PATCH` of an `isPrimary`
 * field on the domain would be the same act spelled as a field assignment, and
 * it would invite the two writes this operation is — demote the incumbent,
 * promote the nominee — to be reachable separately. They are one decision, and
 * the URL says so.
 *
 * It takes no body. Which domain becomes primary is the id in the path, and the
 * only other thing a body could carry is the id of the one to demote — which is
 * not a caller's to name: it is whichever row currently holds the flag, found
 * by the transaction itself.
 *
 * `transactionalDb()` rather than the pooled client: the demotion, the
 * promotion and the audit entry commit together (§84, CODING_STANDARDS 4.2,
 * 4.3), which is criterion 2, and which the default `neon-http` driver cannot
 * do at all.
 */
export const POST = apiRoute(
  async (context, _request, routeContext: RouteContext<"/api/domains/[id]/primary">) => {
    const tenant = requireDomainPromoter(context);
    const id = await uuidRouteParam(routeContext.params, "id");
    const promoted = await promoteDomainToPrimary(tenant, transactionalDb(), id);

    if (promoted === null) {
      // An id that exists nowhere, one belonging to another municipality, one
      // naming a platform subdomain, and one that is not verified and serving —
      // all the same neutral refusal (§15, CODING_STANDARDS 7.2). Criterion 4's
      // "an unverified or inactive domain is refused as primary" arrives here,
      // and deliberately says no more than that about the row.
      throw missingDomain(id);
    }

    // After the transaction, never before: a rollback must leave the cached
    // reads describing the rows that are actually there. ADR-0004's tenant-wide
    // flush, as the registration and the verify both use — a hostname names no
    // section, it is where the whole tenant is served, and the primary decides
    // which address this tenant's outward links are composed from.
    revalidateTenantCache(tenant);

    return apiSuccess<DomainPayload>(domainPayload(promoted, dnsTargets()));
  },
);
