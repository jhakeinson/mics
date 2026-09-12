import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates";
import { requireFeature } from "@/modules/feature-flags";
import { RESIDENT_CONTACT_PERMISSION } from "@/modules/residents/contact";

/**
 * What §44's review queue and §53's merge require of a caller, in §62's and
 * §33's order (PRD §21.3, §22.1, §33, §44, §53; #95, #96).
 *
 * Four checks, in this order and no other, exactly as
 * `src/app/api/residents/authorize.ts` makes them:
 *
 * 1. **A tenant.** The hostname's (§14, CODING_STANDARDS 1.1).
 * 2. **A permission** — *may this actor do this at all* (§21.3).
 * 3. **A scope** — *to which rows* (§22.1). CODING_STANDARDS 1.3 requires both.
 * 4. **The capability**, last (§33, ADR-0013). An actor who does not hold the
 *    permission is refused whether `duplicate_detection` is on or off, which is
 *    what proves the flag granted nothing (CODING_STANDARDS 1.5).
 *
 * **The three permissions are three, and each split is a ticket's point.**
 * `org:duplicate:read` opens the queue; `org:duplicate:review` records a
 * decision. §21.3 gives a municipal employee the first without the second
 * (`src/lib/authorization/role-matrix.ts` argues why): they are §78's reader
 * across barangays and therefore the one who *finds* a cross-barangay
 * duplicate, while judging it belongs to somebody accountable for the records.
 * A single "may use the queue" check would hand them the decision the matrix
 * deliberately withholds, so the reviewer's authorizer requires its own key
 * rather than reusing the reader's. `org:duplicate:merge` is the third and
 * sits the other way round: §21.3 gives a barangay *employee* the review and
 * not the merge, because settling a pair is a judgement and collapsing it is
 * an act on the register.
 *
 * All three take `requireScope` rather than `requireBarangayScope`, and that is the
 * other half of the same design. The scope here is a *predicate over the
 * pair's residents* rather than a barangay to write into — a decision is told
 * which candidate by its id, and that candidate already has two records with
 * two barangays — so a municipality-wide administrator is the actor who can
 * settle a pair that reaches across barangays, and a barangay actor reaches
 * only pairs wholly their own (`listDuplicateCandidates`). An absent scope — a
 * barangay role with no barangay assigned yet (§56.1) — reaches no rows and is
 * refused here rather than silently matching everything
 * (CODING_STANDARDS 1.4).
 *
 * All are async because the gate reads §29's rows, and every path into the
 * queue or the merge awaits one of them.
 */

/**
 * Opening the queue: §21.3's `org:duplicate:read`, with whatever scope the
 * actor has.
 */
export async function requireDuplicateReader(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:duplicate:read");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, DUPLICATE_DETECTION_FLAG);

  return scoped;
}

/**
 * Recording a decision: §21.3's **own** `org:duplicate:review`.
 *
 * The read's permission is deliberately not checked as well. A role holding
 * `review` without `read` is not one §21.3 declares, and requiring both here
 * would put a rule in this file that the matrix does not state — the day such
 * a role exists, the question of whether it may decide is the matrix's to
 * answer and not this handler's.
 *
 * Refusing on the permission before the candidate id is parsed matters here as
 * it does on the registry: an actor who may not decide candidates is refused
 * whatever id they named, so the refusal cannot be used to probe which
 * candidates exist (CODING_STANDARDS 7.2).
 */
export async function requireDuplicateReviewer(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:duplicate:review");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, DUPLICATE_DETECTION_FLAG);

  return scoped;
}

/**
 * Performing §53's merge: §21.3's **third** key, `org:duplicate:merge`.
 *
 * **The one §21.3 withholds from the reviewer, and the reason this is its own
 * authorizer** (#96). A barangay employee holds `org:duplicate:review` and not
 * this: recording that two records are one person is a judgement about what is
 * true, and collapsing them into a survivor is an act on the register — it
 * rewrites a resident's fields and takes another record out of every list,
 * count, search and report. `role-matrix.ts` gives it to the two
 * administrator roles and argues why. Requiring `review` as well would put a
 * rule here the matrix does not state, exactly as the reviewer's authorizer
 * declines to require `read`.
 *
 * The permission is checked **before** the candidate id is parsed, so an actor
 * who may not merge is refused whatever they named and the refusal cannot be
 * used to probe which candidates exist (CODING_STANDARDS 7.2). The capability
 * is checked last, as everywhere else: an actor without the permission is
 * refused identically whether `duplicate_detection` is on or off, which is
 * what proves the flag granted nothing (§33, ADR-0013,
 * CODING_STANDARDS 1.5).
 *
 * **`RESIDENT_CONTACT_PERMISSION` is required beside it, and that is §73
 * rather than a second rule this file invented.** A merge is a field-by-field
 * choice over every field §39 has, and one of them is §51's mobile number —
 * which the registry discloses only to holders of that grant
 * (`maySeeMobileNumber`, `@/modules/residents/contact`). A merger who may not
 * see it cannot choose between two of them, so either the screen would ask
 * them about a field it could not show or the server would resolve it for
 * them; both are worse than the refusal. Requiring it keeps §73's rule
 * structural instead of resting on the observation that §21.3 happens to give
 * both to the same two roles — and because it does, this refuses nobody the
 * matrix means to allow.
 *
 * `requireScope` and not `requireBarangayScope`, for the reviewer's reason:
 * the scope is a predicate over the pair's two residents rather than a
 * barangay to write into, so a municipality-wide administrator is the actor
 * who can merge a pair reaching across barangays and a barangay
 * administrator reaches only pairs wholly their own.
 */
export async function requireDuplicateMerger(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:duplicate:merge");
  requirePermission(tenant, RESIDENT_CONTACT_PERMISSION);

  const scoped = requireScope(tenant);

  await requireFeature(tenant, DUPLICATE_DETECTION_FLAG);

  return scoped;
}

/**
 * The read's pairing as a question rather than a refusal, for the page that has
 * a second answer to give.
 *
 * Not the whole of `requireDuplicateReader`: it says nothing about whether the
 * capability exists here, which is the gate's question and a different one
 * (§33). Hiding on the strength of it is a UX decision either way — the route
 * handler is the enforcement (CODING_STANDARDS 1.6).
 */
export function mayReadDuplicates(context: RequestContext): boolean {
  return hasPermission(context, "org:duplicate:read") && context.scope !== null;
}

/**
 * The decision's pairing, on its own key — what decides whether the queue
 * draws a decision control at all.
 *
 * Its own function and not `mayReadDuplicates` read twice, because the whole
 * requirement is that the screen offers no decision control to somebody the
 * route would refuse: a municipal employee reads this queue and decides nothing
 * on it, and one flag for both would put two buttons in front of them whose
 * every press is a 403 (§21.3, CODING_STANDARDS 1.3, 1.6).
 */
export function mayReviewDuplicates(context: RequestContext): boolean {
  return hasPermission(context, "org:duplicate:review") && context.scope !== null;
}

/**
 * The merge's pairing, on its own key — what decides whether a screen offers
 * to consolidate a confirmed pair at all.
 *
 * Its own function beside `mayReviewDuplicates` and not a synonym for it,
 * because §21.3 makes them different questions of the same person: a barangay
 * employee may settle a pair and may not merge one, so a screen reading one
 * flag for both would offer them a control whose every press is a 403 (§21.3,
 * CODING_STANDARDS 1.3, 1.6). None of it is enforcement — the routes refuse
 * the same caller on their own checks (§63).
 */
export function mayMergeDuplicates(context: RequestContext): boolean {
  return (
    hasPermission(context, "org:duplicate:merge") &&
    // The contact grant too, because the route requires it — see
    // `requireDuplicateMerger` for why §73 makes it part of merging.
    hasPermission(context, RESIDENT_CONTACT_PERMISSION) &&
    context.scope !== null
  );
}
