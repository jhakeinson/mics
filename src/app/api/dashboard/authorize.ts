import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";
import { DASHBOARD_FLAG } from "@/modules/dashboard";
import { requireFeature } from "@/modules/feature-flags";

/**
 * What every §48 widget endpoint requires of a caller, in §62's and §33's order
 * (PRD §21.3, §22.1, §33, §48; #116).
 *
 * Four checks, in this order and no other, exactly as
 * `src/app/api/residents/authorize.ts` and `src/app/api/duplicates/authorize.ts`
 * make them:
 *
 * 1. **A tenant.** The hostname's, and the only municipality any figure here
 *    can be about (§14, CODING_STANDARDS 1.1).
 * 2. **A permission** — `org:report:read`, *may this actor read figures about
 *    this municipality at all* (§21.3).
 * 3. **A scope** — *over which rows* (§22.1). CODING_STANDARDS 1.3 requires
 *    both, and here the scope is what the aggregate is computed under rather
 *    than a filter applied to it: a barangay reader's figure is their
 *    barangay's, because `actorScoped` said so before the count was taken
 *    (`src/modules/dashboard/repository.ts`). An absent scope — a barangay role
 *    with no barangay assigned yet (§56.1) — reaches no rows, and is refused
 *    here rather than silently counting all of them (CODING_STANDARDS 1.4).
 * 4. **The capability**, last (§33, ADR-0013). An actor who does not hold
 *    `org:report:read` is refused whether `dashboard` is on or off, which is
 *    what proves the flag granted nothing: turning it on leaves every refusal
 *    above it exactly as it was (CODING_STANDARDS 1.5). That is the opposite of
 *    the order `src/app/dashboard/access.ts` uses, and both are deliberate —
 *    see that file.
 *
 * **One authorizer for every widget, and that is the seam rather than a
 * convenience.** Phase 9 adds eight more endpoints behind this flag and this
 * permission; a second spelling of the pairing would be the one that forgot the
 * scope, and a figure computed without a scope is a municipality-wide answer
 * handed to a barangay clerk (§22.1). A widget that needed a *different*
 * permission would declare its own function here beside this one, as the
 * duplicate authorizers do, rather than widening this one.
 *
 * Async because the gate reads §29's rows, and every path into a figure awaits
 * it.
 */
export async function requireDashboardReader(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:report:read");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, DASHBOARD_FLAG);

  return scoped;
}

/**
 * The same pairing as a question rather than a refusal, for the page that has a
 * second answer to give.
 *
 * `/dashboard` renders something else for an actor who may not read figures,
 * and it must not decide that from its own copy of the rule: a page that
 * checked the permission but forgot the scope would render widgets whose every
 * read the endpoint refuses (§22.1, CODING_STANDARDS 1.3, 1.4). So the pair
 * lives here beside the refusal it mirrors, and the two cannot drift.
 *
 * Not a substitute for `requireDashboardReader`. Hiding a widget is a UX
 * decision; the route handler is the enforcement, on its own checks, whatever
 * any page decided (§63, CODING_STANDARDS 1.6). The capability is deliberately
 * not asked here either — that is the page's separate question, and
 * `src/app/dashboard/access.ts` asks it.
 */
export function mayReadDashboard(context: RequestContext): boolean {
  return hasPermission(context, "org:report:read") && context.scope !== null;
}
