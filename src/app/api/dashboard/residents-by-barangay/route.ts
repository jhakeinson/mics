import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { residentsByBarangay } from "@/modules/dashboard";

import { requireDashboardReader } from "../authorize";
import type { DashboardDistributionPayload } from "../payload";

/**
 * §48's distribution: how this caller's population is spread across their
 * barangays (PRD §22.1, §33, §47, §48, §52, §61, §62, §82; #118).
 *
 * **One endpoint per aggregate, and this is the one that is not a count.** It
 * is a widget of its own with its own suspense boundary, so a municipality of a
 * hundred and ninety barangays delays this card and not the figure beside it
 * (`src/app/dashboard/widget.tsx`).
 *
 * **Every barangay the caller's scope reaches is in the answer, including the
 * ones at zero** — the repository drives the aggregate from `barangays` through
 * a `LEFT JOIN` for exactly that reason, and the argument is there rather than
 * repeated here. A barangay that has registered nobody is the entry a
 * consolidator is looking for.
 *
 * **The entries sum to `/api/dashboard/total-residents`'s figure**, because
 * both are `actorScoped` over `residentsInCirculation` — §47's archived
 * records, §44's merged ones and the soft-deleted are out of both or out of
 * neither. `tests/integration/dashboard-barangays.test.ts` asserts the equation
 * over one seeded population rather than against a number written down twice.
 *
 * No query string, no id, no pagination: the scope is the resolved context's,
 * and the roster it covers is tens of rows (`listBarangays` argues the size).
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);

  return apiSuccess<DashboardDistributionPayload>({
    entries: await residentsByBarangay(scoped, db),
  });
});
