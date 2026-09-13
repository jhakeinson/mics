import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countResidentsByAgeGroup } from "@/modules/dashboard";
import { resolveClassificationBasis } from "@/modules/residents";

import { requireDashboardReader } from "../authorize";
import type { DashboardAgeGroupsPayload } from "../payload";

/**
 * §48's demographic figures: this caller's minors, adults and senior citizens
 * (PRD §22.1, §33, §40, §47, §48, §61, §62, §82; #117).
 *
 * §62's pipeline in the order `total-residents` establishes it —
 * `requireDashboardReader` takes the tenant, authorizes on `org:report:read`,
 * takes the scope and asks the capability last — and only then is anything
 * counted. There is no municipality, no barangay and no query string in the
 * request, for the reason that route gives: the scope is what the figures are
 * *computed under* rather than a filter over wider ones, so nothing appended to
 * the URL or spoofed into an `x-mics-*` header takes part in the answer (§14,
 * §80).
 *
 * **The basis is resolved once, here, and compiled into the SQL.** One read of
 * this municipality's thresholds (§40) and one calendar day for the whole
 * request, handed to the aggregate — which turns each group into the range of
 * dates of birth it covers and counts them in a single statement. Nothing is
 * classified row by row and no row leaves the database to be sorted into a
 * bucket (CODING_STANDARDS 4.7), and the three figures are one partition of one
 * snapshot, so they sum to `/api/dashboard/total-residents` exactly.
 *
 * Resolved *after* the authorization rather than beside it: reading a
 * municipality's settings is work, and a caller who may not read its figures
 * must not cause it.
 *
 * **The boundary arithmetic is the registry's, in one place.** The aggregate
 * composes `birthDateRangeForAgeGroup`, which is the same function §52's
 * age-group filter and a resident's own page derive from — so a resident on a
 * boundary age is counted in the group the list shows them in and the group
 * their record is labelled with, by construction (ADR-0020).
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);
  const basis = await resolveClassificationBasis(scoped, db);

  return apiSuccess<DashboardAgeGroupsPayload>({
    counts: await countResidentsByAgeGroup(scoped, db, basis),
  });
});
