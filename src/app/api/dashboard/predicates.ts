import type { RequestContext } from "@/lib/auth/request-context";
import { hasPermission } from "@/lib/authorization/permissions";

/**
 * Pure authorization predicates for §48's dashboard, kept free of feature-flag
 * and database imports so callers like the navigation shell and unit tests can
 * ask the exact same rule as `src/app/api/dashboard/authorize.ts` without
 * pulling runtime infrastructure in behind it (CODING_STANDARDS 1.3, 8.1).
 */

/**
 * The same pairing as `requireDashboardReader` as a question rather than a
 * refusal, for the page and navigation shell that have a second answer to give.
 *
 * `/dashboard` renders something else for an actor who may not read figures,
 * and it must not decide that from its own copy of the rule: a page that
 * checked the permission but forgot the scope would render widgets whose every
 * read the endpoint refuses (§22.1, CODING_STANDARDS 1.3, 1.4). So the pair
 * lives beside the refusal it mirrors, and the two cannot drift.
 *
 * Not a substitute for `requireDashboardReader`. Hiding a widget or nav link
 * is a UX decision; the route handler is the enforcement, on its own checks,
 * whatever any page decided (§63, CODING_STANDARDS 1.6). The capability is
 * deliberately not asked here either — that is the gate's separate question.
 */
export function mayReadDashboard(context: RequestContext): boolean {
  return hasPermission(context, "org:report:read") && context.scope !== null;
}
