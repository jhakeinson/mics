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
