import { z } from "zod";

/**
 * What a reader asks a §53 report for, parsed out of the address
 * (PRD §50.1, §53; CODING_STANDARDS 2.1, 6.5; #127).
 *
 * **The address is the state, and there is nowhere else for it to be.** Every
 * parameter that shapes a report is in the query string, so a report can be
 * bookmarked, shared with a colleague and reloaded, and all three come back as
 * the same report. That is §50.1's rule for the registry's list, applied to
 * the surface §53 asks for, and CODING_STANDARDS 6.5 states it as a MUST.
 *
 * **The shape is `residentListQuery`'s, deliberately** (see
 * `src/modules/residents/list-contract.ts`), because four more tickets copy
 * this file and the properties worth copying are that one's:
 *
 * - **Per-field forgiving.** Each field carries its own `.catch`, so
 *   `?sort=nonsense&direction=asc` keeps the direction and quietly re-sorts
 *   rather than discarding both.
 * - **Total.** The object carries a `.catch` as well, so there is no input at
 *   all that makes this throw — a hand-edited or stale address yields the
 *   ordinary report rather than a 500 in a route handler or an error boundary
 *   on a page (CODING_STANDARDS 2.1). The fallback re-parses `{}` rather than
 *   restating the defaults, so what "the ordinary report" is has exactly one
 *   declaration.
 * - **No field names a tenant, a municipality or a barangay, and none may
 *   ever be added.** A report is computed *under* the caller's resolved scope
 *   by a Phase 9 aggregate that takes no such parameter
 *   (`src/modules/dashboard/repository.ts`), so a barangay reader's report
 *   covers their own barangay however the address is shaped. zod strips what
 *   the schema does not name, which is what makes `?barangayId=…` appended by
 *   hand a parameter that takes no part in the answer rather than one the
 *   repository has to remember to ignore (§14, §22.1, §61,
 *   CODING_STANDARDS 1.1, 1.2).
 *
 * **What a report shares with every other report goes here; what one report
 * alone needs goes in its own group, spread into the object below.** That is
 * how #78 and #79 extended the registry's contract without rewriting it, and
 * it is what #130's date window should do to this one: a `REPORT_WINDOW`
 * constant and a spread, not a second schema.
 *
 * Pure — zod and nothing else — so a `"use client"` control may import it
 * without pulling the repository in behind it (CODING_STANDARDS 6.6).
 */

/**
 * What a report's rows may be ordered by.
 *
 * A closed set because it chooses an ordering, and a caller-supplied column
 * name would otherwise be untrusted input choosing one. Two members, and they
 * are the two questions a distribution is read with: *which is biggest* and
 * *where is the one I am looking for*.
 *
 * `total` is the word §48's payloads and §50's list both use for the figure,
 * kept here so a reader comparing a report against the dashboard finds one
 * name for one number.
 */
export const REPORT_SORTS = ["total", "name"] as const;

export type ReportSort = (typeof REPORT_SORTS)[number];

export const REPORT_SORT_DIRECTIONS = ["asc", "desc"] as const;

export type ReportSortDirection = (typeof REPORT_SORT_DIRECTIONS)[number];

/**
 * A report's resting order: the largest figure first.
 *
 * The same order §48's population-by-barangay widget reads in, and that is the
 * point rather than a coincidence — the report and the widget are one
 * aggregate, and a reader who opens the report from the dashboard should not
 * have to re-find the row they were looking at.
 */
export const DEFAULT_REPORT_SORT = "total" satisfies ReportSort;

export const DEFAULT_REPORT_SORT_DIRECTION = "desc" satisfies ReportSortDirection;

/**
 * Which order to answer in — what every §53 report has in common.
 *
 * Both fields stay in the address at their defaults rather than being omitted
 * when unchanged, which is what lets the column headers be plain links: a
 * header's `href` is the parsed query with one field replaced, and a field
 * that vanished at its default would make "sort by name descending" and "sort
 * by name, then flip" two different addresses to build.
 */
/**
 * Exported since #130, which needed exactly this group and nothing else of
 * this file. §53's windowed reports carry an ordering *and* a date range, and
 * the range is rejected rather than forgiven — so they compose their own
 * schema from this constant rather than extending `reportQuery` below. The
 * ordering they get is therefore literally this one, per-field `.catch` and
 * all, instead of a second spelling that agreed until somebody added a third
 * sort. `@/modules/reports/window` is the caller and argues the split.
 */
export const REPORT_ORDERING = {
  sort: z.enum(REPORT_SORTS).catch(DEFAULT_REPORT_SORT),
  direction: z.enum(REPORT_SORT_DIRECTIONS).catch(DEFAULT_REPORT_SORT_DIRECTION),
};

const reportQueryFields = z.object({
  ...REPORT_ORDERING,
});

/**
 * One report's parameters, and **total**: no input makes this throw.
 *
 * Parsed twice per read, by the page and again by the route handler, exactly
 * as the registry's list is: the page parses so the links it renders are
 * addresses the route will answer, and the route parses so it is not relying
 * on a page having done so (CODING_STANDARDS 1.6).
 */
export const reportQuery = reportQueryFields.catch(() => reportQueryFields.parse({}));

export type ReportQuery = z.infer<typeof reportQuery>;

/**
 * One row of a report whose shape is "a named thing, and how many residents it
 * holds".
 *
 * Structural rather than a class or a branded type, so §48's
 * `BarangayPopulation` satisfies it without the dashboard knowing this file
 * exists — which is what lets a report read Phase 9's aggregate unchanged.
 * #129's per-barangay minors and senior citizens are the same shape, and its
 * sex and civil-status breakdowns become it once their labels are applied.
 */
export type ReportRow = {
  readonly name: string;
  readonly total: number;
};

/**
 * The report's rows in the order its address asked for.
 *
 * **In the report and not in the aggregate, on purpose.** §48's
 * `residentsByBarangay` orders largest-first with a total order behind it, and
 * #118 proved that plan and pinned it; a `sort` parameter pushed down into
 * that function would be a shared aggregate widened for one of its callers,
 * and the dashboard would then be ordered by something a report's query string
 * chose. So the report reads the aggregate exactly as the dashboard does and
 * arranges the answer afterwards.
 *
 * **This is not what CODING_STANDARDS 4.7 forbids.** That rule is about
 * paginating in memory — fetching a tenant's rows and slicing them, which
 * fails at §82's scale and returns rows the reader is not entitled to. Nothing
 * is sliced here and nothing is discarded: the input is one row per barangay
 * in the caller's scope, already reduced by the database to tens of rows, and
 * every one of them is in the output. The day a report is windowed, its order
 * has to move into that report's own `ORDER BY` — and a windowed report is a
 * different aggregate, not this function with a `limit`.
 *
 * `toSorted` rather than `sort`, so the caller's array is not reordered under
 * it. The comparison is stable and the input already carries a total order
 * (the aggregate's `total desc, name asc, id asc`), so rows the chosen key
 * cannot separate keep that order — two loads of one address cannot swap them.
 *
 * `localeCompare` for the name, because barangay names are read by people and
 * `"Ñuñoa" < "Poblacion"` is not what a code-unit comparison answers.
 */
export function orderedReportRows<Row extends ReportRow>(
  rows: readonly Row[],
  query: ReportQuery,
): Row[] {
  const ascending = query.direction === "asc" ? 1 : -1;

  return rows.toSorted((left, right) => {
    const by =
      query.sort === "name"
        ? left.name.localeCompare(right.name)
        : left.total - right.total;

    return by * ascending;
  });
}
