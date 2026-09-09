import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";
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

/**
 * The same pairing as a question rather than a refusal, for the caller that
 * has a second answer to give.
 *
 * `/reports` renders something else for an actor who may not read the trail,
 * and it must not decide that from its own copy of the rule: a page that
 * checked the permission but forgot the scope would offer a form whose every
 * read the endpoint refuses (§22.1, CODING_STANDARDS 1.3, 1.4). So the pair
 * lives here beside the refusal it mirrors, and the two cannot drift.
 *
 * Not the whole of `requireAuditReader`: this answers only *may they read the
 * trail*, and says nothing about whether the capability exists here, which is
 * the gate's question and a different one (§33). Hiding on the strength of it
 * is a UX decision either way — the route handler is the enforcement
 * (CODING_STANDARDS 1.6).
 */
export function mayReadAuditHistory(context: RequestContext): boolean {
  return hasPermission(context, "org:audit:read") && context.scope !== null;
}
