/**
 * The barangays module's public surface (PRD §55).
 *
 * `contract.ts` is deliberately not re-exported through here. It is the file
 * the management screen's `"use client"` code imports, and a barrel that also
 * re-exports the repository would pull the database client and the `pg` driver
 * into the browser bundle (CODING_STANDARDS 6.6). A client component imports
 * `@/modules/barangays/contract`; the server imports this.
 *
 * The three mutations are exported and the repository's write functions are
 * not: each of the three commits its audit row in the same transaction as its
 * change (§84), and a caller that could reach `markBarangayStatus` directly
 * would be able to deactivate a barangay with nothing in the trail to say who
 * did.
 */
export {
  createBarangay,
  setBarangayActivation,
  updateBarangay,
  BARANGAY_CREATED,
  BARANGAY_DEACTIVATED,
  BARANGAY_ENTITY_TYPE,
  BARANGAY_REACTIVATED,
  BARANGAY_UPDATED,
} from "./administration";
export {
  findBarangay,
  listBarangays,
  listMunicipalityBarangays,
  type BarangayRecord,
  type BarangayStatus,
} from "./repository";
