/**
 * The dashboard module's public surface (PRD §66).
 *
 * One capability and two aggregates today; Phase 9 adds §48's other metrics
 * behind the same flag, and §49's barangay dashboard is the same figures again.
 *
 * **Not every §48 figure is an aggregate of this module's**, and §48's
 * "Potential duplicates" is the first one that is not (#121). It counts §44's
 * pending candidates, which is the set `/duplicates` lists — pairs, a status,
 * and a scope written over two joined resident rows rather than over one — so
 * it is `countPendingDuplicateCandidates` in `@/modules/duplicates`, beside the
 * list it has to agree with. A copy here would be a second reading of "still
 * awaiting a decision" for the figure and the queue to drift apart on, which is
 * the one thing a figure must not do. What makes it a dashboard widget is the
 * route and the card, not where the `count(*)` lives.
 *
 * What the shape of this barrel has to keep true is that a *widget* never
 * learns which dashboard it is on. Every aggregate below takes a
 * `ScopedRequestContext` and derives its predicate from that, so the same
 * function answers §48's municipality-wide figure and §49's barangay one with
 * no argument distinguishing them and no widget knowing which it rendered.
 *
 * **That is not the same as taking a scope a caller chose, and must not become
 * it.** There is deliberately no parameter here for a municipality or a
 * barangay: a figure is computed *under* the caller's scope rather than
 * computed widely and narrowed afterwards, which is what stops an aggregate
 * becoming a side channel (`./repository.ts` argues it at length). §48's
 * "Population by barangay" is the worked case: `residentsByBarangay` is a
 * *grouped* aggregate of its own, still computed under the reader's scope on
 * both of the tables it joins, rather than the total called once per barangay
 * with somebody else's id (#118).
 *
 * `./capability.ts` is imported directly by the Playwright harness rather than
 * through here, for the reason `@/modules/reports`'s is: this barrel
 * re-exports the repository and the database client with it
 * (CODING_STANDARDS 6.6).
 */
export { DASHBOARD_FLAG } from "./capability";
export {
  RECENT_ACTIVITY_DAYS,
  recentActivityWindow,
  type RecentActivityWindow,
} from "./recent-activity";
export {
  countActiveBarangays,
  countArchivedResidents,
  countResidentsByAgeGroup,
  countResidentsInCirculation,
  countResidentsRegisteredWithin,
  countResidentsUpdatedWithin,
  residentsByBarangay,
  type AgeGroupCounts,
  type BarangayPopulation,
} from "./repository";
