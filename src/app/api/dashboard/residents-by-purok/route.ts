import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { residentsByPurok } from "@/modules/dashboard";

import { requireBarangayDashboardReader } from "../authorize";
import type { DashboardPurokPayload } from "../payload";

/**
 * §49's distribution one level below the barangay: how this caller's barangay
 * is spread across its puroks (PRD §22.1, §33, §39, §47, §49, §61, §62, §82;
 * #123).
 *
 * **The one widget endpoint that is not `requireDashboardReader`'s.** A purok
 * is free text below the barangay and §39 puts no uniqueness on it, so the same
 * name exists in every barangay of a municipality and a municipality-wide fold
 * would be a false figure rather than a coarse one. The authorizer refuses that
 * caller and says why; the permission and the capability are unchanged
 * (`../authorize.ts`).
 *
 * **The entries sum to `/api/dashboard/total-residents`'s figure for the same
 * caller**, the group with no purok recorded included — one `GROUP BY` over the
 * row set that figure counts, with the same `actorScoped` and the same
 * `residentsInCirculation` predicate, so a resident is in exactly one entry and
 * none is dropped for having left §39's optional field empty.
 * `tests/integration/dashboard-purok.test.ts` asserts that against the total
 * endpoint's own answer rather than against a number written down twice.
 *
 * **No entry carries a link, and no filter was added to §50's list to give it
 * one** (#123). The resident list has no purok filter and this phase adds none,
 * so an address here would either invent a filter language for one widget or
 * open a list that ignores the thing clicked — and for a barangay reader the
 * list is already narrowed to their barangay in any case. The figures are the
 * answer; a purok filter for the registry is a separate ticket.
 *
 * No query string, no id, no pagination: the scope is the resolved context's,
 * and a barangay's puroks are a handful of rows.
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireBarangayDashboardReader(context);

  return apiSuccess<DashboardPurokPayload>({
    entries: await residentsByPurok(scoped, db),
  });
});
