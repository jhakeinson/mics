import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireBarangayScope,
  requireScope,
  requireTenant,
  type BarangayScopedRequestContext,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";
import { DASHBOARD_FLAG } from "@/modules/dashboard";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates";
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
 * What §49's population-by-purok figure requires instead (PRD §21.3, §22.1,
 * §33, §39, §49, §78; #123).
 *
 * **The same pairing with one check narrowed, and the narrowing is about the
 * question rather than about the reader.** Every other widget behind
 * `requireDashboardReader` answers whatever scope arrives: a barangay reader
 * gets their barangay's figure, a municipal reader gets the municipality's, and
 * both are true statements about rows the caller may read. This one cannot work
 * that way. A purok is free text *below* the barangay and §39 puts no
 * uniqueness on it, so every barangay in a municipality has a `Purok 1` — and a
 * municipality-wide fold would answer with one bar of several thousand people
 * who live in thirty different places. A reader has no way to see that from the
 * chart, which is what makes it worse than a refusal: it is not a coarser
 * answer, it is a wrong one.
 *
 * **So the refusal is a statement about the aggregate, not a permission.** The
 * actor holds `org:report:read` and is refused anyway; what they are told is
 * that this figure has no meaning at their scope. `FORBIDDEN` with
 * `refusalReason: SCOPE_NOT_BARANGAY`, which is `requireBarangayScope`'s own —
 * reused rather than spelled again here, so the reason code a municipal reader
 * meets is the one every other single-barangay boundary uses
 * (CODING_STANDARDS 1.3, 7.2). A municipal *consolidator* who wants this
 * breakdown is asking for a figure per barangay, which is a different
 * aggregate and a different ticket.
 *
 * **The permission is still asked first, and the capability still last** (§33,
 * ADR-0013, CODING_STANDARDS 1.5). The scope check moves nothing: an actor
 * without `org:report:read` is refused for that, whatever their scope, and
 * turning `dashboard` on hands nobody the figure. `requireBarangayScope` calls
 * `requireScope` itself, so a barangay role with no barangay assigned yet
 * (§56.1) is refused there exactly as it is for every other widget — absent
 * denies rather than widens (1.4).
 *
 * It returns the narrowed context, although the aggregate takes the wider
 * `ScopedRequestContext`: what the repository needs is a scope to compute
 * *under*, and keeping the narrow type at the boundary is what stops this
 * authorizer being swapped for `requireDashboardReader` without the compiler
 * noticing that nothing else changed.
 *
 * §63 and CODING_STANDARDS 1.6 as everywhere: `/dashboard` composes the card
 * only onto a barangay reader's page, and this refuses a municipal caller
 * whatever the page decided.
 */
export async function requireBarangayDashboardReader(
  context: RequestContext,
): Promise<BarangayScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:report:read");

  const scoped = requireBarangayScope(tenant);

  await requireFeature(tenant, DASHBOARD_FLAG);

  return scoped;
}

/**
 * What §48's potential-duplicates figure requires on top of that (PRD §21.3,
 * §33, §44, §48; ADR-0013; #121).
 *
 * **Its own function beside `requireDashboardReader` rather than a widening of
 * it**, which is what that function's docstring said the day a widget needed a
 * different permission would look like. Every other widget on this page counts
 * residents; this one counts §44's candidates, and both halves of what governs
 * them are the queue's rather than the dashboard's.
 *
 * **Two permissions, and each answers a question the other does not.**
 * `org:report:read` is *may this actor read figures about this municipality at
 * all* — the question the page itself was answered on, and the one every card
 * in the grid is behind. `org:duplicate:read` is *may they read §44's
 * candidates*, and the figure is a fact about exactly the rows `/api/duplicates`
 * discloses: "seven pairs are waiting" is a smaller disclosure than the pairs
 * themselves, but it is a disclosure *of* them, and the key §21.3 put in front
 * of the queue is the one that governs it. Requiring both refuses nobody the
 * matrix means to allow — all four roles holding either hold the other
 * (`src/lib/authorization/role-matrix.ts`) — so this is the rule stated
 * structurally rather than resting on that coincidence, exactly as
 * `requireDuplicateMerger` requires §73's contact grant beside its own.
 *
 * **Two capabilities, and both last** (§33, ADR-0013, CODING_STANDARDS 1.5).
 * `dashboard` decides whether this municipality has a dashboard at all;
 * `duplicate_detection` decides whether it hunts for duplicates, and a tenant
 * that does not has no candidate rows for a figure to be about — which is why
 * #121 gates the widget on it rather than showing a permanent zero that reads
 * as "no duplicates" instead of "not looking". Both are asked after the
 * permissions, so an actor holding neither key is refused identically whether
 * either flag is on or off, and turning `duplicate_detection` on hands nobody
 * anything: that 403 is the proof the flag granted nothing.
 *
 * The order between the two gates is deliberate and is not arbitrary either.
 * `dashboard` first, because the surface the caller is on is what a refusal
 * should be about: a municipality without the dashboard answers the same 404
 * here as it does for every other widget, rather than one naming a capability
 * its staff have never been offered.
 */
export async function requireDashboardDuplicateReader(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:report:read");
  requirePermission(tenant, "org:duplicate:read");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, DASHBOARD_FLAG);
  await requireFeature(tenant, DUPLICATE_DETECTION_FLAG);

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
