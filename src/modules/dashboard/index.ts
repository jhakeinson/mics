/**
 * The dashboard module's public surface (PRD §66).
 *
 * One capability and one aggregate today; Phase 9 adds eight more widgets
 * behind the same flag and #122 composes them at a different scope. What the
 * shape of this barrel has to keep true is that a *widget* never learns which
 * dashboard it is on: the aggregates below take the caller's scope as an
 * argument, so composing them for a barangay, a municipality or a comparison
 * across barangays is the caller's decision and not a parameter a widget
 * carries.
 *
 * `./capability.ts` is imported directly by the Playwright harness rather than
 * through here, for the reason `@/modules/reports`'s is: this barrel
 * re-exports the repository and the database client with it
 * (CODING_STANDARDS 6.6).
 */
export { DASHBOARD_FLAG } from "./capability";
export { countResidentsInCirculation } from "./repository";
