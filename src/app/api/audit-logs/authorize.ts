import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { requirePermission } from "@/lib/authorization/permissions";
import { requireFeature } from "@/modules/feature-flags";
import { AUDIT_HISTORY_FLAG } from "@/modules/reports";

/**
 * What both audit-trail routes require of a caller, in §62's and §33's order,
 * so the two cannot drift into requiring different things of the same records.
 *
 * Four checks now. CODING_STANDARDS 1.3's pairing first: the request must name
 * a tenant, the actor must hold the permission — *may they read audit events
 * at all* — and they must have a scope — *which ones*. The scope is not
 * applied here; it travels on the returned context and the repository turns it
 * into a predicate (§61, CODING_STANDARDS 1.2).
 *
 * Then, and only then, the capability: is this municipality's audit history
 * switched on (§29, §33)? Last on purpose, because §33's order is
 * authentication → authorization → feature availability → business logic, and
 * an actor who does not hold `org:audit:read` is refused whether the flag is
 * on or off. The flag is not part of the authorization it follows: it grants
 * nothing, and turning it on leaves every refusal above it exactly as it was
 * (CODING_STANDARDS 1.5).
 *
 * Async because the evaluation reads §29's rows. Both routes await it, which
 * is what keeps the gate on every path into the trail rather than on the one
 * somebody remembered.
 */
export async function requireAuditReader(context: RequestContext): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:audit:read");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, AUDIT_HISTORY_FLAG);

  return scoped;
}
