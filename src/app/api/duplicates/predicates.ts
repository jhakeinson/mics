import type { RequestContext } from "@/lib/auth/request-context";
import { hasPermission } from "@/lib/authorization/permissions";
import { RESIDENT_CONTACT_PERMISSION } from "@/modules/residents/contact";

/**
 * Pure authorization predicates for §44's review queue and §53's merge, kept
 * free of feature-flag and database imports so callers like the navigation
 * shell and unit tests can ask the exact same rules as
 * `src/app/api/duplicates/authorize.ts` without pulling runtime infrastructure
 * in behind them (CODING_STANDARDS 1.3, 8.1).
 */

/**
 * The read's pairing as a question rather than a refusal, for the page and
 * navigation shell that have a second answer to give.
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
