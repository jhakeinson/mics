import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { residentsByBarangay, type BarangayPopulation } from "@/modules/dashboard";

import { orderedReportRows, type ReportQuery } from "./query-contract";

/**
 * §53's first report: how this reader's population is spread across the
 * barangays they can see (PRD §22.1, §47, §48, §53, §61, §82; #118, #127).
 *
 * **It reads Phase 9's aggregate and computes nothing of its own**, which is
 * the whole of what this file is for. `residentsByBarangay` is already a
 * grouped aggregate, scoped on both sides of its join, that lists every
 * barangay including the ones at zero — and it is what §48's
 * population-by-barangay widget renders. A second reading of "which residents"
 * written here would be a second answer to the same question, and the two
 * would drift the first time §47's lifecycle predicate moved: the widget and
 * the report would then disagree about a municipality's population with
 * nothing failing. The acceptance criterion "the figures equal the dashboard's
 * for the same scope" is met by construction rather than by comparison, and
 * `tests/integration/reports-residents-by-barangay.test.ts` asserts the
 * equality anyway, against the dashboard endpoint's own answer.
 *
 * **The scope is the caller's and there is no parameter that could widen it.**
 * The aggregate takes a `ScopedRequestContext` and no municipality or barangay
 * id, so a barangay user's report covers their own barangay because
 * `actorScoped` said so before the count was taken — not because anything here
 * filtered what arrived. That is why `ReportQuery` may carry an ordering and
 * must never carry a scope (`./query-contract.ts`).
 *
 * **What this file adds is the order the address asked for**, and nothing
 * else. Why that is here rather than in the aggregate's `ORDER BY` is
 * `orderedReportRows`'s docstring: #118 proved and pinned the dashboard's
 * plan, and a `sort` parameter pushed down into a shared aggregate is the
 * dashboard ordered by a report's query string.
 *
 * **The shape #129 and #130 copy.** A report is a function here that takes the
 * resolved scope, the pooled database and the parsed query, reads an existing
 * aggregate, and answers rows. It opens no transaction (CODING_STANDARDS 4.3),
 * it holds no permission check — the endpoint's authorizer does that
 * (`src/app/api/reports/authorize.ts`) — and it knows nothing about the flag,
 * because the tier is declared in `./contract.ts` and turned into a gate in
 * one place.
 */
export type BarangayPopulationReport = readonly BarangayPopulation[];

export async function residentsByBarangayReport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ReportQuery,
): Promise<BarangayPopulationReport> {
  return orderedReportRows(await residentsByBarangay(context, db), query);
}
