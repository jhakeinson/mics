import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { recentlyModifiedReport, reportWindowQuery } from "@/modules/reports";

import { requireReportReader } from "../authorize";
import type { ReportActivityPayload } from "../payload";

/**
 * §53's recently-modified report: how many records each barangay changed over
 * a period the caller chooses (PRD §21.3, §22.1, §33, §41, §47, §48, §50.1,
 * §53, §61, §62, §78, §85; #120, #127, #130).
 *
 * `../recently-registered/route.ts`'s handler over the other timestamp, and
 * its docstring is the one to read: same authorizer and same tier, the same
 * throwing window contract and the same reason for it, the same aggregate
 * under the same scope.
 *
 * The one thing worth stating separately is what "modified" counts. Every
 * write to the row moves `updated_at`, including the insert — so a resident
 * registered inside the window and never touched again is in *both* reports.
 * That is §48's reading of its own pair of figures
 * (`countResidentsUpdatedWithin`) rather than a difference introduced here,
 * and the page says it out loud so a reader is not left to discover that the
 * two reports overlap.
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireReportReader(context, "recently-modified");
  const query = reportWindowQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );

  return apiSuccess<ReportActivityPayload>(
    await recentlyModifiedReport(scoped, db, query),
  );
});
