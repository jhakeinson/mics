import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates";
import { requireFeature } from "@/modules/feature-flags";

/**
 * What §44's review queue requires of a caller, in §62's and §33's order
 * (PRD §21.3, §22.1, §33, §44; #95).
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
 * **The two permissions are two, and the split is the ticket's point.**
 * `org:duplicate:read` opens the queue; `org:duplicate:review` records a
 * decision. §21.3 gives a municipal employee the first without the second
 * (`src/lib/authorization/role-matrix.ts` argues why): they are §78's reader
 * across barangays and therefore the one who *finds* a cross-barangay
 * duplicate, while judging it belongs to somebody accountable for the records.
 * A single "may use the queue" check would hand them the decision the matrix
 * deliberately withholds, so the reviewer's authorizer requires its own key
 * rather than reusing the reader's.
 *
 * Both take `requireScope` rather than `requireBarangayScope`, and that is the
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
 * Both are async because the gate reads §29's rows, and every path into the
 * queue awaits one of them.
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
