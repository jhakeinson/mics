import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { seniorCitizensByBarangayReport, reportQuery } from "@/modules/reports";
import { resolveClassificationBasis } from "@/modules/residents";

import { requireReportReader } from "../authorize";
import type { ReportBarangayAgeGroupPayload } from "../payload";

/**
 * §53's senior-citizens-by-barangay report: how many senior citizens each
 * barangay this caller can see has registered (PRD §21.3, §22.1, §33, §40,
 * §47, §53, §61, §62, §82; #118, #127, #129).
 *
 * `minors-by-barangay`'s five steps over the other end of §40's three groups,
 * and every claim that handler makes is made here — the same single grouped
 * aggregate scoped on both sides of its join, the same one basis resolved after
 * the authorization, the same total parse of the address, and every barangay in
 * scope including those with no senior citizens at all.
 *
 * **Core**, for that report's reason, and reachable with `advanced_reports`
 * off given `org:report:read`.
 *
 * **The figures sum to `/api/reports/residents-by-age-group`'s `SENIOR`** for
 * the same caller, by the same construction.
 *
 * "Senior citizens" and not "seniors": it is the term Philippine law and every
 * counter that offers the discount uses (RA 9994, CODING_STANDARDS 9.3).
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireReportReader(context, "senior-citizens-by-barangay");
  const basis = await resolveClassificationBasis(scoped, db);
  const query = reportQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );

  return apiSuccess<ReportBarangayAgeGroupPayload>({
    entries: await seniorCitizensByBarangayReport(scoped, db, basis, query),
  });
});
