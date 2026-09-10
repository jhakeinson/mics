"use client";

import type { ZodError } from "zod";

import { reportWriteFailure as reportFieldedFailure } from "@/components/failure/field-errors";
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
 * Reports a failed write the one way both of §55's forms report one, which is
 * the one way every form reports one (§85).
 *
 * The decision is `@/components/failure/field-errors`'s and the only thing this
 * form contributes is which field names are its own. The half of validation the
 * browser cannot do for itself lands here: the create and the edit parse the
 * same zod contract the route parses, so the only refusal left is the one that
 * took the database to discover — §60's "this municipality already has a
 * barangay with this name", which is true of a name that is perfectly valid one
 * municipality over.
 */
export function reportWriteFailure(
  error: ApiErrorPayload,
  setErrors: (errors: BarangayFieldErrors) => void,
): void {
  reportFieldedFailure(error, isBarangayField, setErrors);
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
