import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countResidentsBySex } from "@/modules/dashboard";

import { requireDashboardReader } from "../authorize";
import type { DashboardSexPayload } from "../payload";

/**
 * §49's population by sex: how this caller's register divides across §39's two
 * values (PRD §22.1, §33, §39, §47, §48, §49, §52, §61, §62, §80, §82; #119).
 *
 * §62's pipeline in the order `total-residents` establishes it —
 * `requireDashboardReader` takes the tenant, authorizes on `org:report:read`,
 * takes the scope and asks the capability last — and only then is anything
 * counted. There is no municipality, no barangay and no query string in the
 * request: the scope is what the distribution is *computed under* rather than a
 * filter over a wider one, so nothing appended to the URL or spoofed into an
 * `x-mics-*` header takes part in the answer (§14, §80).
 *
 * **Both of §39's values are in the answer, whatever the register holds.** The
 * repository folds the `GROUP BY`'s rows onto the column's own declared tuple,
 * so a municipality that has registered nobody female answers `FEMALE: 0`
 * rather than omitting the key — and the chart can say *nobody* instead of
 * leaving a reader to wonder whether the segment was dropped. The argument is
 * in the repository and in `../payload.ts`, not repeated here.
 *
 * **The counts sum to `/api/dashboard/total-residents`'s figure**, because both
 * are `actorScoped` over `residentsInCirculation()` and the column is `not
 * null` — §47's archived records, §44's merged ones and the soft-deleted are
 * out of both or out of neither, and there is no unattributed remainder.
 * `tests/integration/dashboard-distributions.test.ts` asserts the equation over
 * one seeded population rather than against a number written down twice.
 *
 * A widget of its own with its own suspense boundary, so this card settles
 * independently of the five figures beside it (#116).
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);

  return apiSuccess<DashboardSexPayload>({
    counts: await countResidentsBySex(scoped, db),
  });
});
