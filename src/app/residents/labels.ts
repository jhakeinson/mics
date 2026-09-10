import type {
  CIVIL_STATUSES,
  RESIDENT_SEXES,
} from "@/modules/residents/contract";

/**
 * The words a person reads where the column stores a value set (PRD §39).
 *
 * `MALE` and `SINGLE` are the database's vocabulary, not a clerk's, so the
 * labels are written rather than derived — deriving them by title-casing the
 * enum would put the column's spelling on screen and would break the moment a
 * value needs a label that is not its own name.
 *
 * Here rather than beside either screen, because both the registration form
 * and the resident's own page render the same two value sets: the form offers
 * them and the page reports what was chosen, and two copies would be two
 * copies that disagree the first time a label is reworded.
 *
 * Total records over the contract's own tuples, so a value added to §39 is a
 * compile error here rather than a blank cell. Types only from the contract,
 * so a `"use client"` form may import this without pulling the repository into
 * the browser bundle (CODING_STANDARDS 6.6).
 */

export type ResidentSexValue = (typeof RESIDENT_SEXES)[number];
export type CivilStatusValue = (typeof CIVIL_STATUSES)[number];

export const SEX_LABELS: Readonly<Record<ResidentSexValue, string>> = {
  MALE: "Male",
  FEMALE: "Female",
};

export const CIVIL_STATUS_LABELS: Readonly<Record<CivilStatusValue, string>> = {
  SINGLE: "Single",
  MARRIED: "Married",
  WIDOWED: "Widowed",
  SEPARATED: "Separated",
  ANNULLED: "Annulled",
  DIVORCED: "Divorced",
};

/** §47's lifecycle, likewise — what a badge on the resident's page says. */
export const RESIDENT_STATUS_LABELS = {
  ACTIVE: "Active",
  ARCHIVED: "Archived",
  MERGED: "Merged",
} as const satisfies Record<string, string>;
