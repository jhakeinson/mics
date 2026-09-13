import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countResidentsUpdatedWithin, recentActivityWindow } from "@/modules/dashboard";

import { requireDashboardReader } from "../authorize";
import type { DashboardWindowedCountPayload } from "../payload";

/**
 * §48's recently updated records: how many of this caller's scope's records
 * were changed in the last thirty days (PRD §22.1, §33, §47, §48, §52, §61,
 * §62, §78, §82; #120).
 *
 * The sibling of `../new-registrations/route.ts` in every respect but the
 * column, and that file carries the argument for the shape — its own endpoint,
 * §62's order, a window the request cannot name, and a predicate written so an
 * index can serve it. Here the index is
 * `residents_municipality_id_updated_at_idx`.
 *
 * **This figure and that one overlap on purpose.** A resident registered inside
 * the window and corrected inside it is counted by both endpoints, because they
 * answer two questions — how much the register grew, and how much of it was
 * touched — rather than partitioning one. Neither is a share of the other or of
 * the total, and no caller should sum them
 * (`@/modules/dashboard/repository.ts`).
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);
  const window = recentActivityWindow();

  return apiSuccess<DashboardWindowedCountPayload>({
    total: await countResidentsUpdatedWithin(scoped, db, window),
    window,
  });
});
