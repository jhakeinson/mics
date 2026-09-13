import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import {
  countResidentsRegisteredWithin,
  recentActivityWindow,
} from "@/modules/dashboard";

import { requireDashboardReader } from "../authorize";
import type { DashboardWindowedCountPayload } from "../payload";

/**
 * §48's new registrations: how many residents this caller's scope added to the
 * register in the last thirty days (PRD §22.1, §33, §47, §48, §52, §61, §62,
 * §78, §82; #120).
 *
 * Its own endpoint beside `/api/dashboard/total-residents` and
 * `/api/dashboard/recently-updated`, because a widget loads independently and
 * that is only true while its read is its own: one endpoint, one aggregate, one
 * payload (`../payload.ts`). A combined "activity" endpoint answering both
 * figures would make one slow count the other widget's latency and one failing
 * count the other widget's error.
 *
 * The pipeline and its order are `total-residents`' and are argued there:
 * `apiRoute` authenticates and resolves the hostname's tenant,
 * `requireDashboardReader` authorizes, takes the scope and asks the capability
 * last, and only then is anything counted. **The one authorizer is deliberate**
 * — a second spelling of §21.3's pairing would be the one that forgot the
 * scope.
 *
 * **The window is the server's and takes nothing from the request.** There is
 * no query string here either: a period a caller could name would be a figure
 * whose meaning the address decided, and §48 asks for a *stated* period rather
 * than a chosen one (`@/modules/dashboard/recent-activity` argues why it is not
 * configurable). It is answered back on the payload so the widget's link covers
 * the span this count was taken over, and so a reader can see it.
 *
 * **The count is the database's, over an index** (CODING_STANDARDS 4.7). The
 * predicate is `created_at` bare against two bound instants, so
 * `residents_municipality_id_created_at_idx` serves it rather than a scan of
 * the tenant's rows (#80, #81; the repository says why the shape matters).
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);
  // Read once, and answered back: the figure and the address beside it are then
  // the same two days rather than two readings of the clock.
  const window = recentActivityWindow();

  return apiSuccess<DashboardWindowedCountPayload>({
    total: await countResidentsRegisteredWithin(scoped, db, window),
    window,
  });
});
