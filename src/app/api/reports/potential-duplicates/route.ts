import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { potentialDuplicatesQuery, potentialDuplicatesReport } from "@/modules/reports";

import { requireReportReader } from "../authorize";
import { reportDuplicatePairPayload, type ReportDuplicatesPayload } from "../payload";

/**
 * §53's potential-duplicates report: the candidate pairs at the stages the
 * caller asked for, so the work can be assigned (PRD §21.3, §22.1, §33, §41,
 * §42, §44, §47, §48, §53, §61, §62, §73, §82; #95, #96, #121, #127, #130).
 *
 * `residents-by-barangay`'s shape, and three things about this one in
 * particular:
 *
 * **It reads and does not detect.** The reader imports
 * `listDuplicateCandidatesByStatus` — the review queue's own read — and
 * neither `detectDuplicates` nor `findSimilarResidents`. Detection is a write
 * path that files candidate rows inside the create/update transaction, so a
 * report that ran it would cost a trigram scan per row and would write to the
 * register as a side effect of a `GET`. Nothing on this path opens a
 * transaction and nothing issues a write
 * (CODING_STANDARDS 4.3; `tests/integration/reports-advanced.test.ts`
 * captures the statements and asserts it).
 *
 * **The scope is the queue's, over the pair's two residents.** A candidate
 * carries no barangay of its own, so "which pairs this reader reaches" is
 * `pairWithinScope` inside `@/modules/duplicates/repository.ts` — reused, not
 * rewritten — and a barangay reader sees only pairs both of whose records are
 * theirs.
 *
 * **The status is a parameter and the answer says which ones it used.** §48's
 * card counts `PENDING` alone and this report defaults to `PENDING` plus
 * unmerged `CONFIRMED_DUPLICATE`, so the two numbers legitimately differ; the
 * payload carries `statuses` back so no reader can take that for a
 * disagreement. The parse is total and per-field forgiving — `reportQuery`'s
 * contract and not `reportWindowQuery`'s — because a dropped status *narrows*
 * a list whose statuses are printed beside it, where a dropped date would have
 * changed the period in silence (`@/modules/reports/window` argues the split).
 *
 * `getAll` and not `Object.fromEntries`, because `status` repeats: the flat
 * object would keep one occurrence and quietly discard the rest, which is a
 * request answered differently from the one that was sent.
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireReportReader(context, "potential-duplicates");
  const params = new URL(request.url).searchParams;
  const query = potentialDuplicatesQuery.parse({
    ...Object.fromEntries(params),
    status: params.getAll("status"),
  });
  const report = await potentialDuplicatesReport(scoped, db, query);

  return apiSuccess<ReportDuplicatesPayload>({
    candidates: report.candidates.map(reportDuplicatePairPayload),
    statuses: report.statuses,
    total: report.total,
    limit: report.limit,
    offset: report.offset,
  });
});
