"use client";

import type { ZodError } from "zod";

import { reportApiFailure } from "@/components/failure/report-api-failure";
import type { ApiErrorPayload } from "@/lib/errors/contract";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  BARANGAY_FIELDS,
  isBarangayField,
  type BarangayField,
} from "@/modules/barangays/contract";

/**
 * §55's details as inputs, shared by the create form and the edit dialog so the
 * two cannot ask for a barangay's details in two different ways.
 *
 * Built with shadcn's `field`, not `form`: the registry's `form` entry is an
 * empty deprecation stub and Phase 1 committed `field` in its place
 * (CODING_STANDARDS 6.1).
 */

/** The copy for one input. Iterated in the contract's order, so a field added there shows up here. */
type FieldCopy = { label: string; placeholder: string; description?: string };

const COPY: Record<BarangayField, FieldCopy> = {
  name: {
    label: "Name",
    placeholder: "Barangay 1",
    description:
      "Unique within this municipality. Another municipality may use the same name.",
  },
  psgcCode: {
    label: "PSGC code",
    placeholder: "0484822001",
    description:
      "The Philippine Standard Geographic Code — nine or ten digits.",
  },
  address: { label: "Address", placeholder: "Barangay Hall, Rizal Street" },
  contactInformation: {
    label: "Contact information",
    placeholder: "barangay1@example.gov.ph",
  },
};

export type BarangayFormValues = Record<BarangayField, string>;

export const EMPTY_BARANGAY_VALUES: BarangayFormValues = {
  name: "",
  psgcCode: "",
  address: "",
  contactInformation: "",
};

export type BarangayFieldErrors = Partial<BarangayFormValues>;

/**
 * A zod failure as one message per input.
 *
 * An issue with no field path belongs to no input and has nowhere to be shown;
 * the route validates the same schema, so this is not the only thing standing
 * between a bad body and the database (CODING_STANDARDS 1.6, §63).
 */
export function fieldMessages(error: ZodError): BarangayFieldErrors {
  return Object.fromEntries(
    error.issues
      .filter((issue) => typeof issue.path[0] === "string")
      .map((issue) => [issue.path[0], issue.message]),
  );
}

/**
 * The server's field-level answer, as messages on this form's inputs (§85).
 *
 * This is the half of validation the browser cannot do for itself: it parses
 * the same zod contract the route parses, so the only refusals left are the ones
 * that took the database to discover — §60's "this municipality already has a
 * barangay with this name", which is true of a name that is perfectly valid one
 * municipality over.
 *
 * Keys the contract does not recognise are dropped rather than shown: they
 * arrived over HTTP and a name from a newer deployment has no input here to
 * attach to (CODING_STANDARDS 2.1). `null` means the failure blamed no field
 * this form owns, and the caller falls back to reporting `error.message`.
 */
function serverFieldMessages(
  error: ApiErrorPayload,
): BarangayFieldErrors | null {
  const messages = Object.entries(error.fieldErrors ?? {}).filter(([field]) =>
    isBarangayField(field),
  );

  return messages.length === 0 ? null : Object.fromEntries(messages);
}

/**
 * Reports a failed write the one way both forms report one.
 *
 * One report and not both: a message already sitting on the input it is about
 * does not also need a toast, and a failure that blamed no field this form owns
 * has nowhere else to be shown, so it goes to §85's toast carrying the
 * correlation id. Here rather than in each form because the create and the edit
 * had the same six lines, and two copies is how one of them comes to report a
 * duplicate name as a toast the administrator cannot act on.
 */
export function reportWriteFailure(
  error: ApiErrorPayload,
  setErrors: (errors: BarangayFieldErrors) => void,
): void {
  const blamed = serverFieldMessages(error);

  if (blamed === null) {
    reportApiFailure(error);

    return;
  }

  setErrors(blamed);
}

export function BarangayFieldInputs({
  /**
   * Prefixes each input's `id`, because the create form and every row's edit
   * dialog are mounted together and a label may only point at one control.
   */
  idPrefix,
  values,
  errors,
  disabled,
  onChange,
}: {
  idPrefix: string;
  values: BarangayFormValues;
  errors: BarangayFieldErrors;
  disabled: boolean;
  onChange: (field: BarangayField, value: string) => void;
}) {
  return (
    <FieldGroup>
      {BARANGAY_FIELDS.map((field) => {
        const id = `${idPrefix}-${field}`;
        const invalid = errors[field] !== undefined;

        return (
          <Field key={field} data-invalid={invalid}>
            <FieldLabel htmlFor={id}>{COPY[field].label}</FieldLabel>
            <Input
              id={id}
              name={field}
              value={values[field]}
              placeholder={COPY[field].placeholder}
              aria-invalid={invalid}
              disabled={disabled}
              onChange={(event) => onChange(field, event.target.value)}
            />
            {COPY[field].description === undefined ? null : (
              <FieldDescription>{COPY[field].description}</FieldDescription>
            )}
            <FieldError>{errors[field]}</FieldError>
          </Field>
        );
      })}
    </FieldGroup>
  );
}
