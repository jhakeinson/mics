import type { CivilStatus, ResidentSex } from "@/modules/residents";
import type { AgeGroup } from "@/modules/residents/classification";

/**
 * What a §53 report endpoint answers with (PRD §53; #127).
 *
 * **One endpoint, one aggregate, one payload** — #116's rule for §48's
 * widgets, which applies here for the same reason and one more. A combined
 * "all the reports" endpoint would make the slowest report the page's latency
 * and the first failing one the page's error; and because reports are gated
 * individually by their tier (`@/modules/reports/contract`), one endpoint
 * carrying several would have to gate on the union of their flags and would
 * either withhold a core report from a tenant without `advanced_reports` or
 * hand out an advanced one.
 *
 * **An empty report is `entries: []` with a 200, and that is load-bearing.**
 * §53's acceptance asks that a report with no matching rows says so and that
 * an empty result is distinguishable from a failure. The error contract (§85)
 * is what a failure looks like — a non-2xx and an `error` object — so an empty
 * array is unambiguously *the report, with nothing in it*, and the page can
 * say "no rows matched" rather than rendering a blank table. No `empty` flag
 * and no `null`: either would be a second way to spell the same fact.
 */

/**
 * One row of a report over the barangays: the barangay, and how many residents
 * it holds.
 *
 * Structurally §48's `DashboardDistributionEntry`, and separate from it on
 * purpose. The two payloads are read by different surfaces with different
 * lifetimes — a widget in a card and a report a reader sorts — and sharing the
 * type would tie a change on one screen to the other. What they must *not*
 * differ on is the figure, and that is guaranteed where it matters: both are
 * `residentsByBarangay`'s output (`src/modules/dashboard/repository.ts`).
 *
 * `total` and not `count`, which is the word §48's payloads and §50's list
 * both use for the same number.
 *
 * `barangayId` is here because §52's list filter is by id and a row's link is
 * written from it. It names a row of this municipality's own `barangays` — the
 * aggregate was computed under the caller's scope, so there is no id here the
 * reader could not already reach.
 */
export type ReportBarangayEntry = {
  readonly barangayId: string;
  readonly name: string;
  readonly total: number;
};

/**
 * §53's residents-by-barangay report, as one endpoint answers it (#127).
 *
 * **Every barangay the caller's scope reaches, including the ones at zero** —
 * the aggregate drives from `barangays` through a `LEFT JOIN` for exactly that
 * reason. A barangay that has registered nobody is the entry a consolidator is
 * looking for, and a missing row reads as a unit that does not exist.
 *
 * So `entries: []` means the caller's scope holds no barangays at all, which
 * is a different and rarer statement than "no residents" — the page says which
 * (`src/app/reports/residents-by-barangay/page.tsx`).
 *
 * The ordering is not on the payload. It is in the address the caller sent and
 * the page parses the same contract to render its column headers from, so
 * there is one declaration of what order was asked for rather than a request
 * parameter and an echo that can disagree (`@/modules/reports/query-contract`).
 */
export type ReportBarangayPopulationPayload = {
  readonly entries: readonly ReportBarangayEntry[];
};

/**
 * §53's shape for a report over a **closed** value set — one count per declared
 * value, keyed by the value (PRD §39, §40, §49, §53; #119, #129).
 *
 * **The payload is a total record and must stay one.** §49's aggregates answer
 * with every declared value of their column, so a civil status nobody holds is
 * `0` rather than absent; turning that into an array of the values that
 * happened to be non-zero, anywhere between the aggregate and the wire, would
 * throw away the one fact this report exists to state. *Nobody here is widowed*
 * and *nobody recorded it* look identical in a list of rows and different in a
 * record, and a reader of this payload may walk the domain's own tuple and find
 * every key.
 *
 * `DashboardBreakdownPayload` is structurally the same type and this is
 * deliberately not it, for `ReportBarangayEntry`'s reason: the two payloads are
 * read by surfaces with different lifetimes — a chart in a card and a table a
 * reader sorts — and sharing the type would tie a change on one screen to the
 * other. What they must not differ on is the figure, and that is guaranteed
 * where it matters: both are the same aggregate's output
 * (`src/modules/dashboard/repository.ts`).
 *
 * The **rows** a table renders are made from this on the page, by walking the
 * domain's tuple and applying the registry's own labels (`breakdownRows` in
 * `@/modules/reports/query-contract`, `src/app/residents/labels.ts`). The
 * labels are deliberately not on the wire: they are the registry's vocabulary,
 * and a payload publishing its own copy is where a report and the list it opens
 * start calling a value two things.
 *
 * An empty report has no spelling here, and that is right: there is no such
 * thing. Every declared value is a key whatever the register holds, so what a
 * municipality with no residents answers is every key at `0` — which the page
 * says out loud rather than rendering as a table of zeroes
 * (`src/app/reports/breakdown-table.tsx`).
 */
export type ReportBreakdownPayload<Value extends string> = {
  readonly counts: Readonly<Record<Value, number>>;
};

/** §53's residents-by-age-group report — §40's three groups (#129). */
export type ReportAgeGroupsPayload = ReportBreakdownPayload<AgeGroup>;

/** §53's residents-by-sex report — both of §39's values, always (#129). */
export type ReportSexPayload = ReportBreakdownPayload<ResidentSex>;

/**
 * §53's residents-by-civil-status report — all six of §39's instruments (#129).
 *
 * Six keys and not the ones in use: `SEPARATED`, `ANNULLED` and `DIVORCED` are
 * rare enough in a small municipality that "no rows" is the ordinary case, and
 * a report that dropped them would look identical whether the register holds
 * none or the question was never asked.
 */
export type ReportCivilStatusPayload = ReportBreakdownPayload<CivilStatus>;

/**
 * §53's minors-by-barangay and senior-citizens-by-barangay reports, as their
 * endpoints answer them (PRD §40, §53; #129).
 *
 * `ReportBarangayEntry` again, because the row is the same thing — a barangay,
 * and how many residents of it fall in one group — and a second entry type
 * would be two spellings of one row. What differs is which residents the
 * `total` counts, and that is the endpoint's, not the shape's.
 *
 * **Every barangay the caller's scope reaches, including the ones with no
 * minors at all**, for `ReportBarangayPopulationPayload`'s reason: the
 * aggregate drives from `barangays` through a `LEFT JOIN`, and a barangay
 * reporting nobody is exactly the entry programme planning is looking for.
 *
 * So `entries: []` means the caller's scope holds no barangays at all — the
 * same rarer statement that payload's empty answer makes, and the page says
 * which.
 *
 * **The figures sum to the corresponding group's figure on
 * `/api/reports/residents-by-age-group`** for the same caller, because both are
 * `birthDateRangeForAgeGroup` against the request's one basis over
 * `residentsInCirculation` under `actorScoped`. That is a construction rather
 * than a coincidence, and `tests/integration/reports-demographics.test.ts`
 * asserts it against the endpoints' own answers.
 */
export type ReportBarangayAgeGroupPayload = {
  readonly entries: readonly ReportBarangayEntry[];
};
