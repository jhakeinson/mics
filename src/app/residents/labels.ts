import type { AgeGroup } from "@/modules/residents/classification";
import type {
  CIVIL_STATUSES,
  RESIDENT_SEXES,
  ResidentField,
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

/**
 * §40's derived age groups, likewise (#75).
 *
 * "Senior citizen" and not "Senior": it is the term Philippine law and every
 * counter that offers the discount uses (RA 9994), and CODING_STANDARDS 9.3
 * asks for the domain's vocabulary rather than the column's — which here is
 * not even a column, because nothing about §40 is stored.
 *
 * A total record over the pure module's own tuple, so a group added to §40 is
 * a compile error here rather than a blank cell.
 */
export const AGE_GROUP_LABELS: Readonly<Record<AgeGroup, string>> = {
  MINOR: "Minor",
  ADULT: "Adult",
  SENIOR: "Senior citizen",
};

/**
 * The same groups named as populations rather than as one person's reading
 * (#117).
 *
 * A cell on a resident's row says what *that* resident is — "Senior citizen" —
 * and a figure on §48's dashboard says how many there are, which reads as
 * "Senior citizens" beside a number and as nothing else. Two maps rather than a
 * pluralizer, because "Senior citizen" is not "Senior citizen" + "s" by any
 * rule worth writing: it is a phrase whose head is the second word, and English
 * has enough of those that deriving one from the other would be a rule to
 * maintain instead of six words to read.
 *
 * Here beside the singular so both spellings of the vocabulary are in one file,
 * which is this file's whole reason: a dashboard that declared its own would be
 * where "Senior citizen" and "Seniors" start to diverge (CODING_STANDARDS 9.3).
 */
export const AGE_GROUP_PLURAL_LABELS: Readonly<Record<AgeGroup, string>> = {
  MINOR: "Minors",
  ADULT: "Adults",
  SENIOR: "Senior citizens",
};

/**
 * What each of §39's fields is called on screen (#96).
 *
 * Here rather than inside the form's own copy for this file's reason, and one
 * ticket makes it necessary rather than tidy: §53's merge screen names every
 * field twice — once per record — and it is a *server* component, so it cannot
 * read a map that lives in a `"use client"` module's private constant. Two
 * spellings would be a field called "Purok / Sitio" where a clerk enters it
 * and "Purok" where an administrator chooses between two of them, which is the
 * kind of difference that makes somebody wonder whether they are the same
 * field.
 *
 * `ResidentFieldInputs` reads its labels from here and keeps its own
 * placeholders, descriptions and control kinds: those are about *entering* a
 * value and have no meaning on a screen that only compares two.
 *
 * Total over the contract's own field list, so a field added to §39 is a
 * compile error here rather than an unlabelled row on the merge screen.
 */
export const RESIDENT_FIELD_LABELS: Readonly<Record<ResidentField, string>> = {
  firstName: "First name",
  middleName: "Middle name",
  lastName: "Last name",
  suffix: "Suffix",
  dateOfBirth: "Date of birth",
  sex: "Sex",
  civilStatus: "Civil status",
  citizenship: "Citizenship",
  purokSitio: "Purok / Sitio",
  houseNumber: "House number",
  street: "Street",
  additionalAddress: "Additional address information",
  mobileNumber: "Mobile number",
  email: "Email",
};

/** §47's lifecycle, likewise — what a badge on the resident's page says. */
export const RESIDENT_STATUS_LABELS = {
  ACTIVE: "Active",
  ARCHIVED: "Archived",
  MERGED: "Merged",
} as const satisfies Record<string, string>;

/**
 * A resident's full name as it was entered, in the order a Philippine form
 * prints it (§39).
 *
 * Here rather than beside either surface, for this file's own reason: the
 * resident's page and §50's table both render one, and two copies would put
 * two spellings of the same person's name on two screens the first time a
 * suffix or a middle name is handled differently.
 *
 * Not the normalized name, which is unaccented, punctuation-stripped and
 * token-sorted, and is matching machinery rather than a name (ADR-0007). That
 * column never leaves the database.
 *
 * The parts rather than a payload, so both the list row and the record — which
 * are different types carrying the same four fields — can be named by it.
 *
 * The two optional parts are read as `null` *or* `undefined`, because the
 * shapes that carry them disagree and neither is wrong: a record read from the
 * database has `null` where a column is empty, and a body parsed by
 * `registerResidentInput` has an absent key (#93's dialog names the details a
 * clerk has typed but not yet saved). Adapting at each call site would be the
 * same `?? null` written in several places.
 */
export function residentFullName(parts: {
  firstName: string;
  middleName?: string | null;
  lastName: string;
  suffix?: string | null;
}): string {
  return [parts.firstName, parts.middleName, parts.lastName, parts.suffix]
    .filter((part): part is string => part != null && part.length > 0)
    .join(" ");
}
