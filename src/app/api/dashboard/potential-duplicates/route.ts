import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countPendingDuplicateCandidates } from "@/modules/duplicates";

import { requireDashboardDuplicateReader } from "../authorize";
import type { DashboardCountPayload } from "../payload";

/**
 * §48's potential-duplicates figure: how many pairs are still waiting on
 * somebody's judgement (PRD §21.3, §22.1, §33, §44, §48, §61, §62; ADR-0013;
 * #121).
 *
 * **The one widget on this page behind a capability of its own**, and the
 * reason is that a municipality which has not adopted `duplicate_detection` has
 * no candidate rows for the figure to be about. A zero there would read as *no
 * duplicates* when the truth is *not looking*, and absent is the honest answer
 * — it is already the answer that flag gives for the rest of §44, so the widget
 * inherits it rather than inventing a key of its own (§33, §63; `./authorize.ts`
 * argues the pairing at length).
 *
 * **The flag grants nothing, and this refusal is the proof**
 * (CODING_STANDARDS 1.5). Both permissions are required *before* either gate is
 * asked, so an actor without `org:duplicate:read` is refused with a 403 whether
 * the municipality has detection or not — switching the capability on changes
 * what exists here and hands nobody a key they did not hold. Hiding the card is
 * the page's separate decision and is never the enforcement (§63,
 * CODING_STANDARDS 1.6): this handler refuses whatever `src/app/dashboard/page.tsx`
 * decided, and `tests/integration/dashboard-metrics.test.ts` makes that claim
 * without the page's involvement.
 *
 * **The figure is the review queue's own total**, computed by the same
 * predicate `GET /api/duplicates` counts its page against
 * (`countPendingDuplicateCandidates`) — so "12 waiting" on the card and twelve
 * cards on the queue are one statement rather than two that happen to agree.
 * Which pairs that is falls out of the caller's scope applied to the pair's two
 * residents, as it does on the queue: there is no municipality and no barangay
 * in this request, and no query string at all (§14, §22.1, §61, §80).
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardDuplicateReader(context);

  return apiSuccess<DashboardCountPayload>({
    total: await countPendingDuplicateCandidates(scoped, db),
  });
});
