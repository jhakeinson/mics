import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import {
  DomainActivationThrew,
  resolveTxtRecords,
  providerActivation,
  verifyDomain,
} from "@/modules/domains";

import { requireDomainVerifier } from "../../authorize";
import { dnsTargets, domainPayload, type DomainPayload } from "../../payload";
import { domainRegistrar } from "../../provider";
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
 * **The provider boundary is resolved here too** (#139, criterion 1), beside
 * the DNS one and for the same reason: two injected collaborators, both real
 * only at this layer, both drivable from a test. That is what makes an outage,
 * a rejection and a success three cases the integration suite can produce, and
 * what lets it assert the *absence* of a provider call.
 *
 * With both wired, a passing verify registers the hostname with the host and
 * turns it on in the same request — the phase's central rule, and the point at
 * which `findTenantByHostname`'s two columns both say yes. A provider failure
 * leaves the domain verified and dark with the reason recorded, and the next
 * press retries the provider call alone: `verifyDomain` hands an
 * already-verified row straight to the activator without looking anything up.
 *
 * `transactionalDb()` rather than the pooled client: the row and its audit
 * entry commit together (§84, CODING_STANDARDS 4.2, 4.3), which the default
 * `neon-http` driver cannot do at all.
 */
export const POST = apiRoute(
  async (context, _request, routeContext: RouteContext<"/api/domains/[id]/verify">) => {
    const tenant = requireDomainVerifier(context);
    const id = await uuidRouteParam(routeContext.params, "id");

    // One client for both, and `transactionalDb()` rather than the pooled one:
    // every write on this path commits with its audit entry (§84), which the
    // default `neon-http` driver cannot do at all.
    const db = transactionalDb();

    let result;

    try {
      result = await verifyDomain(tenant, db, id, {
        lookup: resolveTxtRecords,
        activate: providerActivation(db, { register: await domainRegistrar() }),
      });
    } catch (cause) {
      // The provider boundary refuses loudly in a production deployment with no
      // credentials (`selectDomainRegistrar`), and that throw must stay loud —
      // it is criterion 2. But by the time it travels, the DNS proof beneath it
      // has already **committed**: `verifyDomain` writes the check and its
      // audit entry in a transaction of their own and only then reaches #139's
      // seam. Leaving without flushing would answer §85's 500 and leave the
      // tenant's cached reads describing a row that moved, so the next screen
      // shows a domain still pending against a database that has it verified.
      //
      // `DomainActivationThrew` is what makes that distinguishable, and the
      // narrowness is the point: a throw from the *check* means the transaction
      // rolled back and nothing moved, and flushing for that one would
      // invalidate a tenant for a write that never happened (ADR-0004,
      // `tests/integration/domain-verification.test.ts`). Only the wrapped case
      // committed. The cause is re-thrown bare, so what reaches `reportFailure`
      // is the boundary's own failure rather than this wrapper.
      if (cause instanceof DomainActivationThrew) {
        revalidateTenantCache(tenant);

        throw cause.cause;
      }

      throw cause;
    }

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
