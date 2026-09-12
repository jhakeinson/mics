import {
  mayMergeDuplicates,
  mayReadDuplicates,
  mayReviewDuplicates,
} from "@/app/api/duplicates/authorize";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { resolveRequestContext } from "@/modules/auth";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates";
import { availableFeature } from "@/modules/feature-flags";

/**
 * What §44's review queue and §53's merge ask of a caller, in the pairing
 * `src/app/api/duplicates/authorize.ts` applies to the routes behind them
 * (PRD §21.3, §33, §44, §53, §63; #95, #96).
 *
 * The permissions come from the route's own authorizer rather than from a copy,
 * so the screen cannot offer a control the route would refuse nor withhold one
 * it would accept (CODING_STANDARDS 1.3, 1.6).
 *
 * The UX half, and only that. Every route refuses the same caller
 * independently, on its own checks (§63) — hiding a button is not what stops
 * anybody.
 */

export type DuplicateReviewAccess = {
  /** Whether this caller may open the queue (§21.3's `org:duplicate:read`). */
  readonly mayRead: boolean;
  /**
   * Whether they may record a decision (§21.3's `org:duplicate:review`).
   *
   * Its own field and not `mayRead` read twice, because the two permissions are
   * two: §21.3 gives a municipal employee `read` without `review`, and one flag
   * for both would put a pair of decision buttons in front of exactly the role
   * the matrix means to exclude — which is this ticket's "the screen offers no
   * decision control to somebody the route would refuse", stated as a type.
   */
  readonly mayReview: boolean;
  /**
   * Whether they may perform §53's merge (§21.3's `org:duplicate:merge`).
   *
   * A third field and not `mayReview` read twice, because §21.3 splits them
   * the other way round from the pair above: a barangay *employee* records the
   * judgement and does not perform the merge, so a screen reading one flag for
   * both would offer them a "Merge" control whose every press is a 403 (#96,
   * `role-matrix.ts`).
   */
  readonly mayMerge: boolean;
};

/**
 * The caller's standing in the queue, or `null` when this municipality has no
 * queue at all.
 *
 * **The capability is asked before the permissions, which is the opposite of
 * the route handler's order, and both are deliberate** (§33, ADR-0013,
 * CODING_STANDARDS 1.5). A handler must never let a flag stand in for a
 * permission, so it authorizes first and its 403 is what proves the flag
 * granted nothing. A page is answering a different question — is there a
 * surface here at all — and the flag is what decides that. A municipality
 * without `duplicate_detection` raises no candidates, so a queue there would be
 * a permanently empty screen advertising a capability the tenant does not have:
 * it is **absent** rather than empty, which is what the 404 on the page says.
 *
 * Every other refusal collapses into the same `null`. A resolution that
 * refused, and a hostname that names no municipality, are a signed-in visitor
 * on the platform's own hostname or on a hostname belonging to nobody, and
 * neither may learn anything about a municipality from which page they were
 * served (§15, CODING_STANDARDS 7.2).
 */
export async function duplicateReviewAccess(): Promise<DuplicateReviewAccess | null> {
  const resolution = await resolveRequestContext();

  if (
    resolution.kind !== "RESOLVED" ||
    !isTenantRequestContext(resolution.context)
  ) {
    return null;
  }

  const { context } = resolution;

  if ((await availableFeature(context, DUPLICATE_DETECTION_FLAG)) === null) {
    return null;
  }

  return {
    mayRead: mayReadDuplicates(context),
    mayReview: mayReviewDuplicates(context),
    mayMerge: mayMergeDuplicates(context),
  };
}
