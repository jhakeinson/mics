/**
 * The residents module's public surface (PRD §38, §66).
 *
 * `contract.ts`, `list-contract.ts`, `calendar.ts`, `classification.ts`,
 * `normalization.ts` and `resident-code.ts` are deliberately not re-exported
 * through here. They are
 * the files the registration form's `"use client"` code and the tests import, and a barrel that also re-exports
 * the repository would pull the database client and the `pg` driver into the
 * browser bundle (CODING_STANDARDS 6.6). A client component imports
 * `@/modules/residents/contract`; the server imports this.
 *
 * `registerResident`, `editResident`, `archiveResident` and `restoreResident`
 * are exported and the repository's write functions are not. Each commits its audit row in the same transaction
 * as the row it describes (§84), and the registration takes its code from a
 * counter that is only gapless while that transaction is open — a caller that
 * could reach `insertResident`, `allocateResidentCode` or `updateResident`
 * directly would be able to file or change a resident with nothing in the
 * trail to say who did, to spend a code outside the transaction that is
 * supposed to return it, or to write a normalization from values it did not
 * hold the lock on (#74). `markResidentArchived` and `markResidentRestored`
 * are withheld for the same reason and one more: each is one half of §47's
 * pairing, and a caller reaching one directly could take a resident out of
 * circulation with nothing recording who did it or why — which is the single
 * thing a soft delete exists to make impossible (#97). `markResidentMerged` is
 * withheld on the same reasoning (#96): withdrawing a record into another is
 * one part of §53's transaction, and a caller that reached it alone could take
 * a resident out of the registry without a survivor holding the chosen values,
 * without the candidate leaving the queue and without §46's entry saying which
 * record survived.
 *
 * `findResidentOrSurvivor` **is** exported beside `findResident`, because it is
 * a read and the two answer different questions: one is "what does this id
 * hold", which is what an edit computes its patch from, and the other is "who
 * is this id about today", which is what a page and an API answer a stale
 * bookmark with (ADR-0006).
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
  type ResidentDuplicateDetection,
} from "./registration";
export { editResident, RESIDENT_UPDATED, type ResidentEdit } from "./editing";
export {
  archiveResident,
  restoreResident,
  RESIDENT_ARCHIVED,
  RESIDENT_RESTORED,
} from "./archival";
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
  countResidentExport,
  findResident,
  findResidentOrSurvivor,
  listResidents,
  openResidentExport,
  residentDayRange,
  residentsArchived,
  residentsBornWithin,
  residentsInCirculation,
  streamResidentExport,
  RESIDENT_EXPORT_PAGE_SIZE,
  type CivilStatus,
  type ResidentArchival,
  type ResidentExportRow,
  type ResidentListRow,
  type ResidentPage,
  type ResidentRecord,
  type ResidentSex,
  type ResidentStatus,
} from "./repository";
