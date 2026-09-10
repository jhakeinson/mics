/**
 * The residents module's public surface (PRD §38, §66).
 *
 * `contract.ts`, `calendar.ts`, `classification.ts`, `normalization.ts` and
 * `resident-code.ts` are deliberately not re-exported through here. They are
 * the files the registration form's `"use client"` code and the tests import, and a barrel that also re-exports
 * the repository would pull the database client and the `pg` driver into the
 * browser bundle (CODING_STANDARDS 6.6). A client component imports
 * `@/modules/residents/contract`; the server imports this.
 *
 * `registerResident` is exported and the repository's write functions are not.
 * The registration commits its audit row in the same transaction as the row it
 * describes (§84), and it takes its code from a counter that is only gapless
 * while that transaction is open — a caller that could reach `insertResident`
 * or `allocateResidentCode` directly would be able to file a resident with
 * nothing in the trail to say who did, or to spend a code outside the
 * transaction that is supposed to return it.
 */
/**
 * §40's *resolution* is here and §40's *arithmetic* is not, and the split is
 * the seam #77 and #79 are written against (#75).
 *
 * `resolveClassificationBasis` reads `system_settings` and the environment, so
 * it belongs to the server and to this barrel. The classification itself is
 * pure — `./classification.ts`, importable by a page, a form or a test without
 * a database — so it stays out, like the contract and the normalization beside
 * it. A caller resolves one basis per request through here and applies it to
 * every row through that file; there is no function anywhere that takes a
 * resident and a database, which is what makes a per-row threshold query
 * impossible to write by accident.
 *
 * §40's *write* is here too and its contract is not (#76).
 * `updateClassificationThresholds` opens the transaction the audit row shares
 * with the two settings rows (§84), so it belongs on the server;
 * `updateClassificationThresholdsInput` is the shared zod contract the editor
 * parses as well as the route, so it stays in `./classification.ts` with the
 * per-value bound it composes.
 */
export { RESIDENT_REGISTRY_FLAG } from "./capability";
export {
  registerResident,
  RESIDENT_ENTITY_TYPE,
  RESIDENT_REGISTERED,
} from "./registration";
export {
  resolveClassificationBasis,
  resolveClassificationThresholds,
  classificationThresholds,
  MINOR_MAX_AGE_SETTING,
  SENIOR_MIN_AGE_SETTING,
  type ClassificationThresholdSource,
  type ResolvedClassificationThresholds,
  type ResolvedThreshold,
} from "./thresholds";
export {
  updateClassificationThresholds,
  CLASSIFICATION_THRESHOLDS_ENTITY_TYPE,
  CLASSIFICATION_THRESHOLDS_UPDATED,
  type ClassificationThresholdWrite,
} from "./threshold-administration";
export type { ResidentClassificationBasis } from "./classification";
export {
  findResident,
  type CivilStatus,
  type ResidentRecord,
  type ResidentSex,
  type ResidentStatus,
} from "./repository";
