import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { countArchivedResidents } from "@/modules/dashboard";

import { requireDashboardReader } from "../authorize";
import type { DashboardCountPayload } from "../payload";

/**
 * §48's archived-records figure: how many of this caller's records have been
 * withdrawn (PRD §21.3, §22.1, §33, §47, §48, §61, §62; #121).
 *
 * The same pipeline as `../total-residents`, with one predicate swapped, and
 * everything that file says about the order of the checks, the absence of a
 * municipality anywhere in the request and the count being the database's holds
 * here word for word rather than being restated.
 *
 * **It carries no capability of its own beyond the dashboard's**, which is
 * #121's decision and the thing that distinguishes this route from its
 * neighbour. Every tenant archives — §47's soft delete shipped for all of them
 * — so a flag over this figure would be one that is on everywhere and that
 * nobody would ever throw, and a key in the registry with no rollout behind it
 * is a key that makes the other flags mean less (§33, CODING_STANDARDS 5.2).
 * The dashboard's own gate is what decides whether the endpoint exists at all,
 * and `requireDashboardReader` is where it is asked.
 *
 * **What it counts is what §52's `ARCHIVED` filter lists** — the same
 * `residentsArchived` fragment, so this number and the page
 * `archivedResidentsHref` opens cannot disagree, including about the
 * soft-deleted: §47's archive *is* the soft delete, so the predicate reaches
 * past `deleted_at` on both sides (`src/modules/residents/repository.ts`).
 *
 * It is deliberately **not** the complement of the total beside it. §44's
 * merged records are out of circulation and are not archived, so the two
 * figures do not add up to the table — see `countArchivedResidents` for why
 * conflating them would send a reader to the wrong screen.
 */
export const GET = apiRoute(async (context) => {
  const scoped = await requireDashboardReader(context);

  return apiSuccess<DashboardCountPayload>({
    total: await countArchivedResidents(scoped, db),
  });
});
