import type { CivilStatus, ResidentSex } from "@/modules/residents";
import type { AgeGroup } from "@/modules/residents/classification";

/**
 * §53's advanced reports read two things this file does not own: §44's
 * candidate payload, which is where the minimization of a pair was decided
 * (#95, §73), and the pair type it maps from. Both are imported rather than
 * restated — a report-shaped copy of a minimization is a second place for it
 * to be widened (#130).
 */
import {
  duplicateCandidatePayload,
  type DuplicateCandidatePayload,
} from "@/app/api/duplicates/payload";
import type { DuplicateCandidatePair } from "@/modules/duplicates";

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
/**
 * §53's two activity reports, as one payload shape (#130).
 *
 * **The window travels back with the rows, and that is the point of the
 * shape.** The address may have carried no window at all — in which case the
 * report was run over §48's thirty days — so a payload of bare entries would
 * leave the page to guess which period its figures describe, and a page that
 * guessed by re-reading the clock could guess differently across a midnight.
 * §48's widgets state their window for the same reason: a figure whose period
 * is only in the URL loses its period the moment the number is copied off the
 * screen.
 *
 * The entries are `ReportBarangayEntry` above, unchanged, because the question
 * these reports answer is *where* — one row per barangay the reader can see,
 * including the ones at zero, which is the row that says a unit filed nothing
 * all quarter. The residents behind a figure are §50's list, reached by a link
 * the page writes over §52's date filters; no report restates the registry.
 */
export type ReportActivityPayload = {
  readonly entries: readonly ReportBarangayEntry[];
  /** Both ends inclusive, on the registry's calendar (§78). */
  readonly window: { readonly from: string; readonly to: string };
};

/**
 * §53's potential-duplicates report (#130).
 *
 * **`statuses` is not decoration and must not be dropped.** §48's dashboard
 * counts `PENDING` pairs alone and this report defaults to `PENDING` plus
 * unmerged `CONFIRMED_DUPLICATE`, so the two figures legitimately differ — and
 * a report that did not say which stages it was showing would read as
 * disagreeing with the card. Carried back from the reader rather than echoed
 * from the request, because the parse normalises the set (deduplicated, in
 * §44's own order) and the page must state what was actually queried.
 *
 * `total`, `limit` and `offset` are the review queue's own window fields
 * (§82), because the page is the queue's page: the report reads
 * `duplicate_candidates` through the same function and inherits its ceiling.
 *
 * The pair itself is deliberately not re-typed here. It is
 * `DuplicateCandidatePair`, already minimized to §73's fields by the queue,
 * and a report-shaped copy would be a second place for that minimization to
 * drift.
 */
export type ReportDuplicatesPayload = {
  readonly candidates: readonly ReportDuplicatePairPayload[];
  readonly statuses: readonly string[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
};

/**
 * One pair, as §44's own queue payload spells it, plus the one field it drops.
 *
 * **The columns are `duplicateCandidatePayload`'s and are not restated here.**
 * That mapper is where §73's minimization of a candidate was decided, and a
 * report-shaped copy of it would be a second place for that decision to be
 * widened by somebody who did not know it was a decision. So the report maps
 * through it and adds one field.
 *
 * **`status`, which the queue deliberately drops.** Its reason for dropping it
 * was precise and does not transfer: every row on §44's queue is `PENDING`, so
 * a field that could only hold one value would invite a consumer to branch on
 * it. This report's rows are at several stages *by design* — that is what its
 * status parameter is — and a reader looking at a mixed list has to be able to
 * tell which pair is waiting for a judgement and which is waiting for a merge,
 * or the list cannot be used to assign anything.
 */
export type ReportDuplicatePairPayload = DuplicateCandidatePayload & {
  readonly status: string;
};

export function reportDuplicatePairPayload(
  candidate: DuplicateCandidatePair,
): ReportDuplicatePairPayload {
  return { ...duplicateCandidatePayload(candidate), status: candidate.status };
}

/**
 * §53's data-quality report: one row per barangay, and the rule it was judged
 * against (#130).
 *
 * **The rule travels**, because a count of "suspect dates" with no rule beside
 * it is a number nobody can act on or reproduce. It carries the two bounds and
 * the day they were resolved against, so a reader can say exactly which
 * records the figure is about — and a reader running the report tomorrow can
 * see that the bounds moved by a day rather than that the register changed.
 *
 * `total` is records with **at least one** issue and is therefore not the sum
 * of the two columns: a record with an empty address and a placeholder
 * birthday is one visit, not two. Named `total` so a row sorts through the
 * report module's one ordering function.
 */
export type ReportDataQualityEntry = {
  readonly barangayId: string;
  readonly name: string;
  readonly incompleteAddress: number;
  readonly suspectDateOfBirth: number;
  readonly total: number;
};

export type ReportDataQualityPayload = {
  readonly entries: readonly ReportDataQualityEntry[];
  readonly rule: {
    /** Today, on the registry's calendar: a later date of birth is in the future. */
    readonly latestPlausible: string;
    /** The oldest plausible date of birth. */
    readonly earliestPlausible: string;
  };
};
