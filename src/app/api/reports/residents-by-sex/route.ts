import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countResidentsBySex } from "@/modules/dashboard";

import { requireReportReader } from "../authorize";
import type { ReportSexPayload } from "../payload";

/**
 * §53's residents-by-sex report: both of §39's values, whatever this caller's
 * scope holds (PRD §21.3, §22.1, §33, §39, §47, §48, §49, §53, §61, §62; #119,
 * #127, #129).
 *
 * Three steps — `residents-by-age-group`'s without the basis, because sex is a
 * column and not a derivation: authorize through the shared authorizer naming
 * this report's key, read §49's **existing aggregate** under the resolved scope
 * on the pooled connection, answer `{ counts }`.
 *
 * **Core**, so it is reachable with `advanced_reports` off given
 * `org:report:read`, and a caller without that permission is refused either way
 * (CODING_STANDARDS 1.5).
 *
 * **A total record over the column's declared tuple, and that is the report.**
 * `countResidentsBySex` folds the `GROUP BY`'s rows onto every value the
 * `pgEnum` declares, so a municipality that has registered no women answers
 * `{ MALE: n, FEMALE: 0 }` rather than omitting the key — which is the whole
 * difference between *nobody here* and *nobody recorded it*. This handler must
 * not reshape that into a list of the values somebody holds
 * (`../payload.ts`).
 *
 * **There is no query parameter that takes part in the answer**, for the reason
 * `residents-by-age-group` gives: the ordering is the page's, over rows it
 * builds from this record. The scope is `actorScoped`'s and no request shape
 * can widen it (§14, §22.1, §61, §80).
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireReportReader(context, "residents-by-sex");

  return apiSuccess<ReportSexPayload>({
    counts: await countResidentsBySex(scoped, db),
  });
});
