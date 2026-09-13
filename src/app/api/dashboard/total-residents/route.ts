import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countResidentsInCirculation } from "@/modules/dashboard";

import { requireDashboardReader } from "../authorize";
import type { DashboardCountPayload } from "../payload";

/**
 * §48's first figure: how many residents this caller's scope holds (PRD §22.1,
 * §33, §47, §48, §61, §62, §82; #116).
 *
 * It follows §62's pipeline in order, and the order is the guarantee:
 * `apiRoute` has already authenticated the request and resolved the hostname's
 * tenant, `requireDashboardReader` narrows that to a tenant context,
 * authorizes, takes the scope and asks the capability last, and only then is
 * anything counted.
 *
 * **There is no municipality and no barangay anywhere in this request**, and
 * there is no query string either. The repository takes the resolved context
 * and applies the tenant predicate and the actor's scope itself (§61,
 * CODING_STANDARDS 1.1, 1.2), so a `municipalityId` or a `barangayId` appended
 * to the URL, put in a body or spoofed into an `x-mics-*` header takes no part
 * in the answer (§14, §80). The scope is *what the figure is computed under*
 * rather than a filter over a wider figure — see the repository — so there is
 * no wider figure in this process for anything to leak.
 *
 * **The count is the database's** (CODING_STANDARDS 4.7). One `count(*)` over
 * the partial index, rather than rows fetched and reduced here, which is the
 * difference between a figure that answers in a millisecond for a municipality
 * of two hundred thousand and one that does not (#80, #81).
 *
 * **The lifecycle exclusion is §50's, not a second copy** — the repository
 * composes `residentsInCirculation`, which is `residentLifecycle`'s own
 * absent-filter arm. That is why this number and the list
 * `dashboardListLink` opens cannot disagree (#116's acceptance criterion,
 * `src/app/dashboard/metric-links.ts`).
 *
 * **The flag granted nothing.** `org:report:read` is required before the gate
 * is asked, so an actor without it is refused identically whether this
 * municipality has the dashboard or not — `tests/integration/dashboard-metrics.test.ts`
 * is the proof, and it makes it without this page's involvement
 * (CODING_STANDARDS 1.6).
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);

  return apiSuccess<DashboardCountPayload>({
    total: await countResidentsInCirculation(scoped, db),
  });
});
