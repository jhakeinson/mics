import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { residentsByAgeGroupAndBarangay } from "@/modules/dashboard";
// The pure classification file for §40's own vocabulary and the barrel for
// what the request resolved: `AgeGroup` is declared in `./classification.ts`,
// which the barrel re-exports only the basis from.
import type { AgeGroup } from "@/modules/residents/classification";
import type { ResidentClassificationBasis } from "@/modules/residents";

import { orderedReportRows, type ReportQuery, type ReportRow } from "./query-contract";

/**
 * §53's two per-barangay demographic reports: minors by barangay, and senior
 * citizens by barangay (PRD §22.1, §40, §47, §48, §53, §61, §82; #118, #129).
 *
 * **They read one aggregate and compute nothing of their own**, which is
 * `./residents-by-barangay.ts`'s shape and its reason. The crossing of §40's
 * groups with the barangay is `residentsByAgeGroupAndBarangay` in
 * `@/modules/dashboard` — a single grouped aggregate, scoped on both sides of
 * its join, listing every barangay in the caller's scope including the ones
 * that have registered nobody. Writing a second reading of "which residents"
 * or of "which ages" here would be a second answer to a question §48 already
 * answers, and the two would drift the first time §47's lifecycle predicate or
 * §40's boundary rule moved.
 *
 * **That is what makes "the per-barangay figures sum to the corresponding
 * age-group figure" true by construction** rather than by comparison: the
 * aggregate composes `birthDateRangeForAgeGroup` against the request's one
 * basis over `residentsInCirculation` under `actorScoped`, which is exactly
 * what `countResidentsByAgeGroup` composes.
 * `tests/integration/reports-demographics.test.ts` asserts the equality anyway,
 * against the endpoints' own answers.
 *
 * **Two exported functions, each naming its own group, rather than one taking
 * an `ageGroup`.** A group is not a scope and a parameter carrying one would
 * be safe — but `src/app/dashboard/metric-links.ts` settles the same question
 * the same way, and for the reason it gives: a report's figure has to name the
 * set it is a count of at the point where a drift would be visible. A route
 * handler that passed a group along would put the decision "which group is
 * this report" at the call site, one file away from the key the route already
 * names. Both call the private reader below, so there is still one reading.
 *
 * **The scope is the caller's and there is no parameter that could widen it.**
 * The aggregate takes a `ScopedRequestContext` and no municipality or barangay
 * id, so a barangay user's report covers their own barangay because
 * `actorScoped` said so before the counts were taken — not because anything
 * here filtered what arrived (§14, §22.1, §61, CODING_STANDARDS 1.1, 1.2).
 *
 * **The basis is the request's one basis, resolved by the route and passed
 * through.** Nothing here reads a threshold or a clock, so the buckets these
 * reports count and the labels any other surface renders cannot disagree across
 * midnight or across a threshold change (ADR-0020, #75, #76).
 *
 * These files open no transaction (CODING_STANDARDS 4.3) and hold no permission
 * check — `src/app/api/reports/authorize.ts` does that — and know nothing about
 * the flag, because both reports are **core** and the tier is declared once in
 * `./contract.ts`.
 */

/** One barangay's entry in either report: the unit, and its figure. */
export type BarangayAgeGroupEntry = ReportRow & {
  readonly barangayId: string;
};

export type BarangayAgeGroupReport = readonly BarangayAgeGroupEntry[];

/**
 * §53's minors by barangay: how many minors each barangay in this caller's
 * scope has registered, every barangay including those with none (§40, §53).
 */
export async function minorsByBarangayReport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  basis: ResidentClassificationBasis,
  query: ReportQuery,
): Promise<BarangayAgeGroupReport> {
  return ageGroupByBarangay(context, db, basis, query, "MINOR");
}

/**
 * §53's senior citizens by barangay, and otherwise word for word the report
 * above (§40, §53).
 *
 * "Senior citizen" rather than "senior" throughout this report, because it is
 * the term Philippine law and every counter that offers the discount uses
 * (RA 9994) — `src/app/residents/labels.ts` is where the vocabulary is settled
 * and `AGE_GROUP_PLURAL_LABELS` is what the page renders.
 */
export async function seniorCitizensByBarangayReport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  basis: ResidentClassificationBasis,
  query: ReportQuery,
): Promise<BarangayAgeGroupReport> {
  return ageGroupByBarangay(context, db, basis, query, "SENIOR");
}

/**
 * The reading both reports above are: the crossing, narrowed to one of §40's
 * groups, in the order the address asked for.
 *
 * **Private, and it is the group the two exports differ in.** The narrowing is
 * a projection of a total record the aggregate already answered with — the
 * three groups partition each barangay's population, so picking one out is not
 * a filter over rows and nothing is discarded that a second query would have to
 * be asked for.
 *
 * **The order is applied here and not in the aggregate's `ORDER BY`**, for
 * `orderedReportRows`' reason: the aggregate is shared, and a `sort` parameter
 * pushed down into it would be a shared aggregate ordered by one caller's query
 * string. Nothing is sliced and nothing is dropped, so this is not what
 * CODING_STANDARDS 4.7 forbids — the input is one row per barangay in the
 * caller's scope, already reduced by the database to tens of rows.
 */
async function ageGroupByBarangay(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  basis: ResidentClassificationBasis,
  query: ReportQuery,
  ageGroup: AgeGroup,
): Promise<BarangayAgeGroupReport> {
  const population = await residentsByAgeGroupAndBarangay(context, db, basis);

  return orderedReportRows(
    population.map((barangay) => ({
      barangayId: barangay.barangayId,
      name: barangay.name,
      total: barangay.counts[ageGroup],
    })),
    query,
  );
}
