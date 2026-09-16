import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { serverEnv } from "@/lib/env";
import type { HostnameConfig } from "@/lib/tenant/hostname";
import { listTenantDomains, registerDomain, registerDomainInput } from "@/modules/domains";

import { requireDomainReader, requireDomainRegistrar } from "./authorize";
import {
  dnsTargets,
  domainPayload,
  type DomainListPayload,
  type DomainPayload,
} from "./payload";

/**
 * The tenant's own hostnames (PRD §12, §87; ticket #137, stories 1 and 2) —
 * read and registered through the same §62 pipeline every other surface uses
 * (ADR-0001).
 *
 * There is no id in the path and none in the body. The rows this answers for
 * and the row it writes are the hostname-resolved tenant's, and the repository
 * applies that predicate itself (§61, CODING_STANDARDS 1.1, 1.2), so a
 * `municipalityId` arriving in a query string, a body or an `x-mics-*` header
 * takes no part in either (§14, §80). An administrator trying to register a
 * hostname for another municipality therefore does not meet a check that
 * refuses them by name: they register it for their own, and on the other
 * tenant's hostname they meet the same `NOT_FOUND` a hostname belonging to
 * nobody gets (§15, CODING_STANDARDS 7.2).
 *
 * **Registering a custom domain resolves nothing.** The row is a claim; a
 * request arriving on that hostname 404s exactly as an unknown hostname does,
 * because `findTenantByHostname` requires `is_verified AND is_active` and the
 * row satisfies neither (story 11). The one hostname that resolves at once is a
 * subdomain of the platform's own root domain, which has nothing to prove —
 * `registerDomain`'s docblock argues that decision.
 */

/**
 * The deployment's hostname configuration, read once at the boundary and passed
 * down, so the classification is a pure function of its arguments and a test
 * drives it without an environment (ADR-0002).
 */
function hostnameConfig(): HostnameConfig {
  const env = serverEnv();

  return {
    platformHostnames: env.PLATFORM_HOSTNAMES,
    rootDomain: env.NEXT_PUBLIC_ROOT_DOMAIN,
  };
}

export const GET = apiRoute(async (context) => {
  const tenant = requireDomainReader(context);
  const domains = await listTenantDomains(tenant, db);
  // Read once for the whole list rather than per row (see `dnsTargets`).
  const targets = dnsTargets();

  return apiSuccess<DomainListPayload>(
    domains.map((domain) => domainPayload(domain, targets)),
  );
});

/**
 * `POST`, because the hostname is a new row rather than a change to one: §12
 * allows a municipality several, and a second registration adds to the list.
 *
 * The transaction goes through `transactionalDb()` rather than `db`: the domain
 * row and its audit row have to commit together (§84, CODING_STANDARDS 4.2,
 * 4.3), and the default driver cannot open a transaction at all.
 */
export const POST = apiRoute(async (context, request) => {
  const tenant = requireDomainRegistrar(context);

  // Parsed before the transaction opens, so an empty or absurd hostname is
  // refused with nothing written and nothing to roll back (CODING_STANDARDS
  // 2.3, 2.4). Whether it is *claimable* needs the deployment's configuration
  // and is `registerDomain`'s answer, not this contract's.
  const input = registerDomainInput.parse(await readJsonBody(request));
  const domain = await registerDomain(tenant, transactionalDb(), input, hostnameConfig());

  // After the transaction, not before: a rollback must leave the cached reads
  // describing the rows that are actually there. ADR-0004's tenant-wide flush,
  // because a hostname names no section — it is where the whole tenant is
  // served — and because it is what makes the new row visible on the
  // registrant's own cached read of `GET` above.
  revalidateTenantCache(tenant);

  // 201, and the created row: the administrator needs the DNS records back
  // from the registration itself (story 2), not from a second request.
  return apiSuccess<DomainPayload>(domainPayload(domain, dnsTargets()), { status: 201 });
});
