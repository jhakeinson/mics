/**
 * The residents module's public surface (PRD §38, §66).
 *
 * `contract.ts`, `normalization.ts` and `resident-code.ts` are deliberately
 * not re-exported through here. They are the files the registration form's
 * `"use client"` code and the tests import, and a barrel that also re-exports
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
export { RESIDENT_REGISTRY_FLAG } from "./capability";
export {
  registerResident,
  RESIDENT_ENTITY_TYPE,
  RESIDENT_REGISTERED,
} from "./registration";
export {
  findResident,
  type CivilStatus,
  type ResidentRecord,
  type ResidentSex,
  type ResidentStatus,
} from "./repository";
