import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countActiveBarangays } from "@/modules/dashboard";

import { requireDashboardReader } from "../authorize";
import type { DashboardCountPayload } from "../payload";

/**
 * §48's coverage figure: how many barangays this caller's scope holds that are
 * **active** (PRD §22.1, §33, §47, §48, §55, §61, §62; #118).
 *
 * The same four checks in the same order as every other widget endpoint, from
 * the one authorizer they share (`../authorize.ts`): the hostname's tenant, the
 * §21.3 permission, the §22.1 scope, and the capability last so the flag is
 * seen to grant nothing.
 *
 * **An inactive barangay is not coverage**, which is the only thing this
 * endpoint decides that the total-residents one does not — and it is decided in
 * SQL, against the column's own enum (`@/modules/dashboard`). §47 keeps a
 * deactivated unit's row, so the difference between this figure and a bare
 * roster count is a merged or renamed barangay that stopped accepting records.
 *
 * There is no query string and no id: the scope is the resolved context's and
 * the aggregate is computed under it, so nothing a caller can put in a URL, a
 * body or an `x-mics-*` header takes any part in the answer (§14, §80,
 * CODING_STANDARDS 1.1, 1.2).
 *
 * It answers with `DashboardCountPayload` because it is a count — the same
 * shape as §48's first figure, and read by the same kind of card.
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);

  return apiSuccess<DashboardCountPayload>({
    total: await countActiveBarangays(scoped, db),
  });
});
