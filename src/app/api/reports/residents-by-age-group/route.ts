import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countResidentsByAgeGroup } from "@/modules/dashboard";
import { resolveClassificationBasis } from "@/modules/residents";

import { requireReportReader } from "../authorize";
import type { ReportAgeGroupsPayload } from "../payload";

/**
 * §53's residents-by-age-group report: this caller's minors, adults and senior
 * citizens (PRD §21.3, §22.1, §33, §40, §47, §48, §53, §61, §62, §82; #117,
 * #127, #129).
 *
 * `residents-by-barangay`'s four steps, with §40's basis resolved between the
 * authorization and the read:
 *
 * 1. Authorize through the shared authorizer, naming *which report this is*.
 *    This one is **core**, so `reportFlag` answers `null` and it is reachable
 *    with `advanced_reports` off given `org:report:read` — and a caller without
 *    that permission is refused whether the capability is on or off, which is
 *    what proves the flag grants nothing (CODING_STANDARDS 1.5).
 * 2. Resolve the request's **one** classification basis — this municipality's
 *    thresholds and one calendar day — *after* the authorization, because
 *    reading a municipality's settings is work a caller who may not read its
 *    figures must not cause. One basis, so nothing on this report can be
 *    counted against different thresholds or, across midnight, a different day
 *    (ADR-0020, #75, #76).
 * 3. Read §48's **existing aggregate** under the resolved scope, on the pooled
 *    connection and in no transaction (CODING_STANDARDS 4.3). Nothing about
 *    which residents, or about where §40's boundaries fall, is decided here:
 *    `countResidentsByAgeGroup` turns each group into the range of dates of
 *    birth it covers and counts all three in one statement, so the figures are
 *    one partition of one snapshot and sum to `/api/reports/residents-by-sex`'s
 *    and to §48's total exactly.
 * 4. Answer `{ counts }` — a **total record** over §40's three groups, so a
 *    group nobody falls into reads `0` rather than being absent.
 *
 * **There is no query parameter that takes part in the answer.** The report's
 * address carries an ordering, which the *page* applies to the rows it renders;
 * the counts themselves are not ordered and nothing here parses the URL. The
 * scope is `actorScoped`'s and no request shape can widen it (§14, §22.1, §61,
 * §80).
 *
 * **The figures equal §48's.** `/api/dashboard/age-groups` and this route are
 * two readers of one function against one municipality's thresholds, so they
 * cannot differ — only in that the dashboard's is behind the `dashboard`
 * capability and this is not.
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireReportReader(context, "residents-by-age-group");
  const basis = await resolveClassificationBasis(scoped, db);

  return apiSuccess<ReportAgeGroupsPayload>({
    counts: await countResidentsByAgeGroup(scoped, db, basis),
  });
});
