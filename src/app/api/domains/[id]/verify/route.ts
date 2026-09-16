import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { resolveTxtRecords, verifyDomain } from "@/modules/domains";

import { requireDomainVerifier } from "../../authorize";
import { dnsTargets, domainPayload, type DomainPayload } from "../../payload";
import { missingDomain } from "../../refusal";

/**
 * Checking one registered hostname against DNS, on demand (PRD §8.3, §12, §87;
 * ticket #138, story 4).
 *
 * **A `POST` to a named sub-resource**, the shape `/api/residents/[id]/archive`
 * uses and for the same reason: the request is not a read of the row — it makes
 * the platform perform a lookup and, when the record is there, moves the domain
 * through §87's lifecycle and writes an audit entry naming the actor. `GET`
 * would make it cacheable and repeatable, which are the two things the minimum
 * interval exists to stop it being.
 *
 * It takes no body. What is being checked is decided entirely by the row —
 * whose token, whose hostname — and a body could only be a second, untrusted
 * opinion about one of them.
 *
 * **The DNS boundary is resolved here**, at the layer that is allowed to decide
 * what talks to the outside world (ADR-0002), and handed in. That is what makes
 * every case in `tests/integration/domain-verification.test.ts` drivable — a
 * missing record, a wrong one, a resolver that will not answer — and what lets
 * a test prove the minimum interval by asserting the boundary was **not**
 * called. Nothing else in the module performs a lookup, and
 * `tests/unit/domain-dns-boundary.test.ts` scans the tree to keep it that way.
 *
 * #139's provider registration plugs in one layer down, at `DomainActivator`;
 * this route passes no activator, so a passing verify here leaves the domain
 * verified and **not serving** — `findTenantByHostname` requires both columns,
 * so the hostname still resolves no tenant (criterion 5).
 *
 * `transactionalDb()` rather than the pooled client: the row and its audit
 * entry commit together (§84, CODING_STANDARDS 4.2, 4.3), which the default
 * `neon-http` driver cannot do at all.
 */
export const POST = apiRoute(
  async (context, _request, routeContext: RouteContext<"/api/domains/[id]/verify">) => {
    const tenant = requireDomainVerifier(context);
    const id = await uuidRouteParam(routeContext.params, "id");

    const result = await verifyDomain(tenant, transactionalDb(), id, {
      lookup: resolveTxtRecords,
    });

    if (result === null) {
      throw missingDomain(id);
    }

    // After the transaction, never before: a rollback must leave the cached
    // reads describing the rows that are actually there. ADR-0004's tenant-wide
    // flush, as the registration does — a hostname names no section, it is
    // where the whole tenant is served.
    //
    // Conditional on something having been written, which a failed check has —
    // it moves `verification_checked_at`, `verification_attempts` and the
    // reason, and those are what the administrator's own screen is showing
    // them. The two paths that answer from what was already stored have not:
    // flushing on those would hand an administrator holding the control down a
    // tenant-wide invalidation at request rate, which is the cost the minimum
    // interval exists to refuse.
    if (result.wrote) {
      revalidateTenantCache(tenant);
    }

    return apiSuccess<DomainPayload>(domainPayload(result.domain, dnsTargets()));
  },
);
