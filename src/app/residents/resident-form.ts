import type { ZodError } from "zod";

import type { ResidentPayload } from "@/app/api/residents/payload";
import { reportWriteFailure as reportFieldedFailure } from "@/components/failure/field-errors";
import type { ApiErrorPayload } from "@/lib/errors/contract";
import {
  isResidentField,
  RESIDENT_FIELDS,
  type ResidentField,
} from "@/modules/residents/contract";

/**
 * What §39's form *holds*, and what it *sends* — the pure half of the two
 * resident forms (PRD §39, §45, §85; #73, #74).
 *
 * Split from `./resident-fields.tsx`, which renders the inputs, because these
 * five functions decide the wire semantics of an edit and nothing about how
 * it looks: what a record looks like as form strings, which of them a clerk
 * actually changed, and how a refusal lands on an input.
 * `changedResidentFields` in particular is where "an edit is a patch" is
 * implemented in the browser — a regression there would resend the whole form
 * and make the patch guarantee do no work — so CODING_STANDARDS 8.1 wants it
 * testable directly, which `tests/unit/resident-form.test.ts` does. Reaching
 * it through rendered markup would be testing the wrong thing.
 *
 * Not a `"use client"` module itself, in the shape
 * `@/components/failure/field-errors` uses: it is imported *by* client
 * components, and everything here is a plain function call rather than a
 * component boundary. It imports one erased type from the payload and
 * nothing else server-side (CODING_STANDARDS 6.6).
 */

export type ResidentFormValues = Record<ResidentField, string>;

/**
 * Every input starts empty, including the two selects.
 *
 * Empty rather than pre-picked: `MALE` and `SINGLE` are the first values of
 * their enums, and defaulting to them would file that answer for every clerk
 * who did not look. §39 makes both required, so the contract refuses a blank
 * one and the clerk is asked.
 */
export const EMPTY_RESIDENT_VALUES: ResidentFormValues = {
  firstName: "",
  middleName: "",
  lastName: "",
  suffix: "",
  dateOfBirth: "",
  sex: "",
  civilStatus: "",
  citizenship: "",
  purokSitio: "",
  houseNumber: "",
  street: "",
  additionalAddress: "",
  mobileNumber: "",
  email: "",
};

/**
 * One resident's record as this form's strings — the edit form's starting
 * point, and the value its patch is computed against (#74).
 *
 * `null` becomes `""` because that is what an empty `<input>` holds, and the
 * contract turns it back into `null` on the way out. The round trip is
 * therefore lossless in the only direction that matters: a field left alone
 * compares equal to where it started and is not in the patch at all, so an
 * absent optional detail is not resent as a clear.
 *
 * `mobileNumber` is read defensively because the payload's key is *optional*:
 * a caller without `org:resident:update` is served a record with no such
 * field (§51, §73). Such a caller cannot reach the edit form — the same
 * permission gates both — so this is the case that should not arise, spelled
 * as an empty input rather than as `undefined` reaching a controlled
 * component.
 *
 * `residentCode`, `barangayId` and `barangayName` are not here, and there is
 * nowhere for them to go: the type is keyed by `ResidentField`, which is the
 * contract's field list.
 */
export function residentFormValues(
  resident: ResidentPayload,
): ResidentFormValues {
  const text = (value: string | null | undefined) => value ?? "";

  return {
    firstName: resident.firstName,
    middleName: text(resident.middleName),
    lastName: resident.lastName,
    suffix: text(resident.suffix),
    dateOfBirth: resident.dateOfBirth,
    sex: resident.sex,
    civilStatus: resident.civilStatus,
    citizenship: text(resident.citizenship),
    purokSitio: text(resident.purokSitio),
    houseNumber: text(resident.houseNumber),
    street: text(resident.street),
    additionalAddress: text(resident.additionalAddress),
    mobileNumber: text(resident.mobileNumber),
    email: text(resident.email),
  };
}

/**
 * The form's strings as the contract's values.
 *
 * Every input is a string because that is what an `<input>` holds; the
 * contract turns the blank ones into `null` and refuses the required ones. The
 * two selects are sent as `undefined` when untouched rather than as `""`, so
 * the refusal a clerk sees is "choose a sex" rather than "expected MALE,
 * received empty string".
 *
 * Shared by both forms, and taking a partial set so the edit form can hand it
 * the changed fields only: a patch that never mentions `sex` must not acquire
 * the key by passing through here (#74).
 */
export function submittedValues(
  values: Partial<ResidentFormValues>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).map(([field, value]) => [
      field,
      // Only the selects can hold the empty string as "untouched"; for a text
      // input `""` is a cleared field, which the contract reads as `null`.
      value === "" && (field === "sex" || field === "civilStatus") ? undefined : value,
    ]),
  );
}

/**
 * The fields a clerk actually changed, as the patch body #74's endpoint takes.
 *
 * Computed in the browser rather than by sending the whole form back, because
 * `PATCH` means *a field the caller did not send is unchanged* and a form that
 * resent every field would make that guarantee do no work — every edit's audit
 * row would then have to be filtered server-side to avoid naming fields
 * nobody touched, and a field the form had failed to render would arrive as a
 * clear.
 *
 * String comparison against the values the form started with, which is exactly
 * what a person means by "changed": typing over a value and typing it back is
 * not an edit. An empty object is a real answer and the caller's to handle —
 * the route refuses one too (§85), but a request nobody needed to make is
 * better not made.
 */
export function changedResidentFields(
  initial: ResidentFormValues,
  current: ResidentFormValues,
): Partial<ResidentFormValues> {
  return Object.fromEntries(
    RESIDENT_FIELDS.filter((field) => current[field] !== initial[field]).map((field) => [
      field,
      current[field],
    ]),
  );
}

export type ResidentFieldErrors = Partial<ResidentFormValues>;

/**
 * A zod failure as one message per input.
 *
 * An issue with no field path belongs to no input, and is `formLevelMessage`'s
 * to show; the route validates the same schema either way, so this is not the
 * only thing standing between a bad body and the database
 * (CODING_STANDARDS 1.6, §63).
 */
export function fieldMessages(error: ZodError): ResidentFieldErrors {
  return Object.fromEntries(
    error.issues
      .filter((issue) => typeof issue.path[0] === "string")
      .map((issue) => [issue.path[0], issue.message]),
  );
}

/**
 * Reports a failed write the one way every form reports one (§85).
 *
 * The decision is `@/components/failure/field-errors`'s and the only thing
 * this form contributes is which field names are its own.
 */
export function reportWriteFailure(
  error: ApiErrorPayload,
  setErrors: (errors: ResidentFieldErrors) => void,
): void {
  reportFieldedFailure(error, isResidentField, setErrors);
}

/**
 * The refusal that blamed no input, or `null` when every issue named one.
 *
 * The edit contract has exactly one such rule — the empty patch — and its
 * wording lives on the refine in `@/modules/residents/contract` rather than
 * being restated at the form. A second copy is how a form and the handler
 * behind it come to disagree about why a save was refused, which is the drift
 * #74 is written to avoid.
 *
 * The first such issue and not all of them: there is one rule, and a list of
 * form-level refusals under a button would be a different design than §85's.
 */
export function formLevelMessage(error: ZodError): string | null {
  return error.issues.find((issue) => issue.path.length === 0)?.message ?? null;
}
