import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { recentlyRegisteredReport, reportWindowQuery } from "@/modules/reports";

import { requireReportReader } from "../authorize";
import type { ReportActivityPayload } from "../payload";

/**
 * §53's recently-registered report: how many residents each barangay added to
 * the register over a period the caller chooses (PRD §21.3, §22.1, §33, §41,
 * §47, §48, §50.1, §53, §61, §62, §78, §85; #120, #127, #130).
 *
 * `residents-by-barangay`'s four lines, with one difference and it is the
 * whole of this ticket:
 *
 * 1. Authorize through the shared authorizer, naming which report this is.
 *    `recently-registered` is **advanced**, so `reportFlag` answers
 *    `advanced_reports` and `requireReportReader` asks §29 for it — *after*
 *    the permission and the scope, so a caller without `org:report:read` is
 *    refused identically whether the capability is on or off
 *    (CODING_STANDARDS 1.5). This handler still never names the flag.
 * 2. **Parse the address through a contract that throws.** `reportQuery` is
 *    total and a malformed `sort` yields the ordinary order; `reportWindowQuery`
 *    is not, and a malformed, half-open, backwards or over-long window is a
 *    `ZodError` that `apiRoute`'s mapper turns into §85's `VALIDATION_FAILED`
 *    and a 422. The reason the two contracts differ is argued in
 *    `@/modules/reports/window` and is worth one sentence here: a forgiving
 *    filter widens a list the reader can see, and a forgiving window silently
 *    answers a different question under the heading the reader supplied.
 * 3. Read the aggregate under the resolved scope, on the pooled connection and
 *    in no transaction (CODING_STANDARDS 4.3), through the registry's own
 *    lifecycle predicate.
 * 4. Answer `{ entries, window }` — the window included because the address
 *    may have carried none, in which case the report was run over §48's
 *    thirty days and the reader has to be told so.
 *
 * **Nothing in the request can widen the answer.** The query contract names no
 * municipality and no barangay, and zod strips what it does not name; the
 * aggregate takes no such parameter either (§14, §22.1, §61, §80,
 * CODING_STANDARDS 1.1, 1.2).
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireReportReader(context, "recently-registered");
  const query = reportWindowQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );

  return apiSuccess<ReportActivityPayload>(
    await recentlyRegisteredReport(scoped, db, query),
  );
});
