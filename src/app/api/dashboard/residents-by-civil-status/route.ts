import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countResidentsByCivilStatus } from "@/modules/dashboard";

import { requireDashboardReader } from "../authorize";
import type { DashboardCivilStatusPayload } from "../payload";

/**
 * §49's population by civil status: how this caller's register divides across
 * §39's six instruments (PRD §22.1, §33, §39, §47, §48, §49, §52, §61, §62,
 * §80, §82; #119).
 *
 * Word for word `../residents-by-sex/route.ts`'s arrangement with one column
 * swapped, and its docstring is where the pipeline, the scope and the sum are
 * argued. What is worth saying here is why the answer has six keys rather than
 * the ones in use: `SEPARATED`, `ANNULLED` and `DIVORCED` are rare in a small
 * municipality, so "no rows" is the ordinary case for them and a payload that
 * omitted them would look the same whether the register holds none or the
 * question was never asked.
 *
 * A separate endpoint from the sex distribution rather than one "demographics"
 * answer carrying both, which is #116's rule: one endpoint, one aggregate, one
 * card — so a slow or failing distribution costs its own card and not the one
 * beside it.
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);

  return apiSuccess<DashboardCivilStatusPayload>({
    counts: await countResidentsByCivilStatus(scoped, db),
  });
});
