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
 * **No capability check, deliberately** (ADR-0023). Phase 4 gated this on
 * `advanced_reports` because the trail was the only capability that existed end
 * to end and #54 needed something real to prove the gating seam on. §46 says
 * every important mutation *must* generate an audit event; it does not say
 * "unless the tenant has bought reporting", and a flag whose safe default is
 * `false` (CODING_STANDARDS 5.2) meant a municipality could not read its own
 * change history until somebody switched a reporting key on. Accountability is
 * not an optional depth of reporting, so the trail answers to `org:audit:read`
 * and the actor's scope and to nothing else. The seam #54 proved is unharmed:
 * `advanced_reports` still gates `/reports` and its panel, and the
 * route-handler half of the proof is
 * `tests/integration/feature-flag-gating.test.ts` against the duplicate
 * queue's `duplicate_detection`.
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
 * Now the whole of `requireAuditReader` as a boolean, which it was not while
 * the trail was gated, and it still is not a substitute for it: `/reports` asks
 * this *and* `availableFeature(ADVANCED_REPORTS_FLAG)`, because whether that
 * page exists for this municipality is the gate's question and a different one
 * (§33, ADR-0013). Hiding on the strength of either is a UX decision — the
 * route handler is the enforcement (CODING_STANDARDS 1.6).
 */
export function mayReadAuditHistory(context: RequestContext): boolean {
  return hasPermission(context, "org:audit:read") && context.scope !== null;
}
