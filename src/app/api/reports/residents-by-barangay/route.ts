import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { reportQuery, residentsByBarangayReport } from "@/modules/reports";

import { requireReportReader } from "../authorize";
import type { ReportBarangayPopulationPayload } from "../payload";

/**
 * §53's residents-by-barangay report: how this caller's population is spread
 * across the barangays they can see (PRD §21.3, §22.1, §33, §47, §53, §61,
 * §62, §82; #118, #127).
 *
 * **The shape #129 to #133 copy**, and it is four lines on purpose:
 *
 * 1. Authorize through the shared authorizer, naming *which report this is*.
 *    The tier declared in `@/modules/reports/contract` decides whether
 *    `advanced_reports` is asked for, so this handler never names a flag and
 *    cannot forget one. `residents-by-barangay` is **core**, so it is
 *    reachable with the capability off given `org:report:read` — and a caller
 *    without that permission is still refused, which is what proves the flag
 *    grants nothing (CODING_STANDARDS 1.5).
 * 2. Parse the address through the module's own contract. The parse is total,
 *    so a hand-edited parameter yields the ordinary report rather than a 422 —
 *    and the page parsed the same schema to build the links it rendered, so
 *    the two cannot disagree about what was asked for.
 * 3. Read an **existing aggregate**, under the resolved scope, on the pooled
 *    connection and in no transaction (CODING_STANDARDS 4.3). Nothing about
 *    "which residents" is decided here.
 * 4. Answer `{ entries }`.
 *
 * **Nothing in the request can widen the answer.** The query contract names no
 * municipality and no barangay, and zod strips what it does not name, so
 * `?barangayId=…` or `?municipalityId=…` appended to this address takes no
 * part in the answer; the aggregate takes no such parameter either. A barangay
 * reader's report is their own barangay's, and another municipality's is
 * unreachable by any request shape (§14, §22.1, §61, §80,
 * CODING_STANDARDS 1.1, 1.2).
 *
 * **The figures equal §48's.** `/api/dashboard/residents-by-barangay` and this
 * route are two readers of one function, so they cannot differ about a
 * municipality's population — only about the order they present it in, which
 * is this route's query string and the dashboard's fixed largest-first.
 *
 * `request` is taken for its URL alone: the search parameters are the report's
 * whole input.
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireReportReader(context, "residents-by-barangay");
  const query = reportQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );

  return apiSuccess<ReportBarangayPopulationPayload>({
    entries: await residentsByBarangayReport(scoped, db, query),
  });
});
