import {
  CIVIL_STATUS_LABELS,
  RESIDENT_FIELD_LABELS,
  SEX_LABELS,
  type CivilStatusValue,
  type ResidentSexValue,
} from "@/app/residents/labels";
import type { ResidentMergeField } from "@/modules/duplicates/merge-contract";
import { isResidentField } from "@/modules/residents/contract";

/**
 * How §53's merge screen prints one record's value for one field, and which
 * keys a refusal from the merge route may blame (PRD §39, §53, §85; #96).
 *
 * Pure, and importing only labels and the contract, so the `"use client"` form
 * and the server component that frames it read the same words
 * (CODING_STANDARDS 6.6, 8.1). The labels themselves are
 * `@/app/residents/labels`' — a field is called the same thing where a clerk
 * enters it and where an administrator chooses between two of them.
 */

export { RESIDENT_FIELD_LABELS as RESIDENT_MERGE_FIELD_LABELS };

/**
 * What a person sees where the column holds a value.
 *
 * The enums are spelled in words, because `MALE` and `SINGLE` are the
 * database's vocabulary and the whole screen is somebody reading two records
 * against each other — a column of enum constants is the one presentation that
 * makes two identical values look like a decision.
 *
 * An empty value is a dash and not a blank cell, and that is the point of the
 * function: "this record has no middle name" is a fact the administrator is
 * choosing *between*, so it has to be visible. A blank cell reads as a
 * rendering failure, and a cell that silently fell back to the other record's
 * value would be the screen hiding the choice it is asking for.
 *
 * `dateOfBirth` is printed as stored, which is ISO and is what the registry
 * prints everywhere else: it is a calendar date rather than an instant, so
 * there is no time zone to read it on and nothing to convert (§39's column).
 */
export function mergeFieldDisplay(
  field: ResidentMergeField,
  value: string | null,
): string {
  if (value === null || value.length === 0) {
    return "—";
  }

  if (field === "sex") {
    return SEX_LABELS[value as ResidentSexValue] ?? value;
  }

  if (field === "civilStatus") {
    return CIVIL_STATUS_LABELS[value as CivilStatusValue] ?? value;
  }

  return value;
}

/**
 * The choice of which record survives, as a field name a refusal can blame.
 *
 * It is the one key in the merge's body that is not a §39 field, and it is the
 * key the route blames when a caller names a survivor that is not one of the
 * two records (`lockPair`). Declared here so the form and the contract agree
 * about its spelling.
 */
export const MERGE_SURVIVOR_FIELD = "survivorId";

export type MergeFormField = ResidentMergeField | typeof MERGE_SURVIVOR_FIELD;

/**
 * Whether a key the server blamed is one this form has somewhere to put.
 *
 * The server's `fieldErrors` arrive over HTTP, so they are untrusted input like
 * any other body: a key from a newer deployment must not become a message with
 * no control to sit beside (CODING_STANDARDS 2.1). `isResidentField` is the
 * registry's own predicate, reused rather than restated, plus the one key this
 * form adds.
 */
export function isMergeFormField(value: string): value is MergeFormField {
  return value === MERGE_SURVIVOR_FIELD || isResidentField(value);
}
