import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { requirePermission } from "@/lib/authorization/permissions";

/**
 * What both audit-trail routes require of a caller, in §62's order, so the two
 * cannot drift into requiring different things of the same records.
 *
 * All three checks, and CODING_STANDARDS 1.3's pairing: the request must name
 * a tenant, the actor must hold the permission — *may they read audit events
 * at all* — and they must have a scope — *which ones*. The scope is not
 * applied here; it travels on the returned context and the repository turns it
 * into a predicate (§61, CODING_STANDARDS 1.2).
 */
export function requireAuditReader(context: RequestContext): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:audit:read");

  return requireScope(tenant);
}
