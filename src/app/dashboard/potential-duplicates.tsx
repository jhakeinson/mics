import type { DashboardCountPayload } from "@/app/api/dashboard/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { potentialDuplicatesHref } from "./metric-links";
import { WidgetFigure } from "./widget-frame";

/**
 * §48's potential-duplicates figure (PRD §33, §44, §48, §63, §85; ADR-0001,
 * ADR-0004, ADR-0010; ticket 121).
 *
 * The heading and the sentence under it, declared beside the component that
 * fills the card so the page composing the slot and the widget filling it name
 * the same figure. They are rendered once, by `DashboardWidget`, outside both
 * boundaries.
 */
export const POTENTIAL_DUPLICATES_TITLE = "Potential duplicates";

/**
 * "Waiting for a decision" rather than "found", because that is what the number
 * is: a pair somebody has already judged is not on it, whichever way they
 * judged (CONTEXT.md's *Duplicate Candidate*).
 */
export const POTENTIAL_DUPLICATES_DESCRIPTION =
  "Pairs that may be the same person, still waiting for a decision.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const POTENTIAL_DUPLICATES_PROBE = "potential-duplicates";

/**
 * How many of §44's pairs this reader's scope still has to settle, linked at
 * the queue where they are settled.
 *
 * **The widget behind a capability, and the one place on this page where a card
 * can be absent rather than empty** (§33, §63). A municipality that has not
 * adopted `duplicate_detection` raises no candidates, so this figure would be a
 * permanent zero reading as *no duplicates* when the truth is *not looking* —
 * and the page therefore sends no markup for it at all: nothing greyed out,
 * nothing saying "ask your administrator", no heading (`./access.ts`,
 * `./page.tsx`). The safe default is off and a change reaches other instances
 * within the evaluation cache's TTL (ADR-0010).
 *
 * **That the card is here says nothing about what the caller may read.** The
 * page hides it on the capability alone; `/api/dashboard/potential-duplicates`
 * requires `org:report:read` *and* `org:duplicate:read` on its own account,
 * before either gate, and refuses a caller who holds neither identically
 * whether detection is on or off (§33, CODING_STANDARDS 1.5, 1.6). §21.3 gives
 * both keys to the same four roles, so no actor is offered this card and then
 * refused it today — and if the matrix ever splits them, the refusal renders
 * here as this card's own error state while every sibling widget renders its
 * figure, which is the arrangement already in place for every other refusal.
 *
 * The read is cached and tagged `dashboard` like its siblings (ADR-0004), which
 * is what makes a decision on the queue move this figure: the decision route
 * names that section (ticket 113, ticket 121). `force-cache` is safe here for
 * `./total-residents.tsx`'s reason and one more — ADR-0004's key does not cover
 * a capability's state, and the only caller is a page that evaluates *both*
 * `dashboard` and `duplicate_detection` before it fetches, so an entry written
 * while detection was on is unreachable once it is off rather than merely
 * unlikely.
 */
export async function PotentialDuplicatesWidget() {
  const result = await serverApiFetch<DashboardCountPayload>(
    "/api/dashboard/potential-duplicates",
    { tags: ["dashboard"] },
  );

  return result.ok ? (
    <WidgetFigure
      value={result.data.total}
      // §44's queue, which lists exactly the pairs this number counted
      // (`./metric-links.ts`).
      href={potentialDuplicatesHref()}
      label="Review these pairs"
    />
  ) : (
    <ApiErrorAlert error={result.error} />
  );
}
