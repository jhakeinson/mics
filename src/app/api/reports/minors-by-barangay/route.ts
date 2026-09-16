import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { minorsByBarangayReport, reportQuery } from "@/modules/reports";
import { resolveClassificationBasis } from "@/modules/residents";

import { requireReportReader } from "../authorize";
import type { ReportBarangayAgeGroupPayload } from "../payload";

/**
 * §53's minors-by-barangay report: how many minors each barangay this caller
 * can see has registered (PRD §21.3, §22.1, §33, §40, §47, §53, §61, §62, §82;
 * #118, #127, #129).
 *
 * `residents-by-barangay`'s shape with §40's basis resolved between the
 * authorization and the read:
 *
 * 1. Authorize through the shared authorizer, naming *which report this is*.
 *    **Core** — §48 already publishes the age groups at this reader's scope and
 *    the population per barangay, and this is the two crossed — so it is
 *    reachable with `advanced_reports` off given `org:report:read`, and a
 *    caller without that permission is refused either way
 *    (CODING_STANDARDS 1.5).
 * 2. Resolve the request's **one** classification basis, after the
 *    authorization, for `residents-by-age-group`'s reason. One basis, so the
 *    buckets these figures are counted into and the labels any other surface
 *    renders cannot disagree across midnight (ADR-0020).
 * 3. Parse the address through the module's own contract. The parse is total,
 *    so a hand-edited parameter yields the ordinary report rather than a 422,
 *    and the page parsed the same schema to build the links it rendered.
 * 4. Read the aggregate under the resolved scope, on the pooled connection and
 *    in no transaction (CODING_STANDARDS 4.3).
 * 5. Answer `{ entries }` — one per barangay in scope, **including those that
 *    have registered no minors**, at zero.
 *
 * **One grouped aggregate, not the age-group count called once per barangay.**
 * `residentsByAgeGroupAndBarangay` is scoped on both sides of its join and
 * takes no parameter naming a municipality or a barangay, which is what stops
 * this report becoming the side channel a per-barangay loop with a
 * caller-supplied id would be (`@/modules/dashboard` argues it in its barrel).
 *
 * **Nothing in the request can widen the answer.** The query contract names no
 * municipality and no barangay, and zod strips what it does not name, so
 * `?barangayId=…` appended to this address takes no part in it. A barangay
 * reader's report is their own barangay's row and nothing else (§14, §22.1,
 * §61, §80, CODING_STANDARDS 1.1, 1.2).
 *
 * **The figures sum to `/api/reports/residents-by-age-group`'s `MINOR`** for
 * the same caller, because both compose `birthDateRangeForAgeGroup` against one
 * basis over `residentsInCirculation` under `actorScoped`.
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireReportReader(context, "minors-by-barangay");
  const basis = await resolveClassificationBasis(scoped, db);
  const query = reportQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );

  return apiSuccess<ReportBarangayAgeGroupPayload>({
    entries: await minorsByBarangayReport(scoped, db, basis, query),
  });
});
