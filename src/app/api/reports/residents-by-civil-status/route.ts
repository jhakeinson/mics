import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countResidentsByCivilStatus } from "@/modules/dashboard";

import { requireReportReader } from "../authorize";
import type { ReportCivilStatusPayload } from "../payload";

/**
 * §53's residents-by-civil-status report: all six of §39's instruments,
 * whatever this caller's scope holds (PRD §21.3, §22.1, §33, §39, §47, §48,
 * §49, §53, §61, §62; #119, #127, #129).
 *
 * `residents-by-sex`' three steps, word for word, over the other of §49's two
 * registry distributions — and the "every declared value is a key" promise
 * matters more here than anywhere: `SEPARATED`, `ANNULLED` and `DIVORCED` are
 * rare enough in a small municipality that no rows is the ordinary case, so a
 * report that listed only what somebody holds would be indistinguishable from
 * one where the question was never asked.
 *
 * `ANNULLED` and `DIVORCED` are two instruments and are two rows, because they
 * are two different things in Philippine law — the column's own docstring is
 * where that is argued, and the aggregate counts whatever it declares.
 *
 * **Core**, and there is no query parameter that takes part in the answer.
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireReportReader(context, "residents-by-civil-status");

  return apiSuccess<ReportCivilStatusPayload>({
    counts: await countResidentsByCivilStatus(scoped, db),
  });
});
