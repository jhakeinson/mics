import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";

/**
 * What both audit-trail routes require of a caller, in §62's and §33's order,
 * so the two cannot drift into requiring different things of the same records.
 *
 * Three checks, and no fourth. CODING_STANDARDS 1.3's pairing is the whole of
 * it: the request must name a tenant, the actor must hold the permission —
 * *may they read audit events at all* — and they must have a scope — *which
 * ones*. The scope is not applied here; it travels on the returned context and
 * the repository turns it into a predicate (§61, CODING_STANDARDS 1.2).
 *
 * **No capability check, and that is the decision rather than an omission.**
 * Phase 4 gated this on `advanced_reports`; #102 took the gate off, because
 * §46's trail is accountability and not an optional depth of reporting.
 * ADR-0023 argues it and is not restated here. What the reader of this file
 * needs is that there is no flag to look for, and that
 * `tests/unit/audit-trail-is-ungated.test.ts` fails if one comes back.
 *
 * Synchronous, as every other ungated authorizer here is
 * (`../branding/authorize.ts`, `../users/authorize.ts`): the gate was the only
 * thing it awaited. Both routes call it before they parse anything, which is
 * what keeps the refusal on every path into the trail rather than on the one
 * somebody remembered.
 */
export function requireAuditReader(context: RequestContext): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:audit:read");

  return requireScope(tenant);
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
 * Still not a substitute for `requireAuditReader`, and the reason changed with
 * #102 rather than going away. It used to be that this answered only *may they
 * read the trail* while the authorizer also asked whether the capability was
 * there; now the authorizer has no capability to ask about, and the second
 * question belongs to the caller: `/reports` asks this *and*
 * `availableFeature(ADVANCED_REPORTS_FLAG)`, because whether that page exists
 * for this municipality is the gate's question and a different one from whether
 * this actor may read what it would render (§33, ADR-0013). Hiding on the
 * strength of either is a UX decision — the route handler is the enforcement
 * (CODING_STANDARDS 1.6).
 */
export function mayReadAuditHistory(context: RequestContext): boolean {
  return hasPermission(context, "org:audit:read") && context.scope !== null;
}
