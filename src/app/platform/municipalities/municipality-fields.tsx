"use client";

import type { ZodError } from "zod";

import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { MUNICIPALITY_FIELDS, type MunicipalityField } from "@/modules/municipalities/contract";

/**
 * §57's details as inputs, shared by the create form and the edit dialog so the
 * two cannot ask for a municipality's details in two different ways.
 *
 * Built with shadcn's `field`, not `form`: the registry's `form` entry is an
 * empty deprecation stub and Phase 1 committed `field` in its place
 * (CODING_STANDARDS 6.1).
 */

/** The copy for one input. Iterated in the contract's order, so a field added there shows up here. */
type FieldCopy = { label: string; placeholder: string; description?: string };

const COPY: Record<MunicipalityField, FieldCopy> = {
  name: { label: "Name", placeholder: "Municipality of San Roque" },
  province: { label: "Province", placeholder: "Northern Samar" },
  region: { label: "Region", placeholder: "Region VIII (Eastern Visayas)" },
  psgcCode: {
    label: "PSGC code",
    placeholder: "0484822000",
    description: "The Philippine Standard Geographic Code — nine or ten digits.",
  },
};

export type MunicipalityFormValues = Record<MunicipalityField, string>;

export const EMPTY_MUNICIPALITY_VALUES: MunicipalityFormValues = {
  name: "",
  province: "",
  region: "",
  psgcCode: "",
};

/**
 * A zod failure as one message per input.
 *
 * An issue with no field path belongs to no input and has nowhere to be shown;
 * the route validates the same schema, so this is not the only thing standing
 * between a bad body and the database (CODING_STANDARDS 1.6, §63).
 */
export function fieldMessages(error: ZodError): Partial<MunicipalityFormValues> {
  return Object.fromEntries(
    error.issues
      .filter((issue) => typeof issue.path[0] === "string")
      .map((issue) => [issue.path[0], issue.message]),
  );
}

export function MunicipalityFieldInputs({
  /**
   * Prefixes each input's `id`, because the create form and the edit dialog are
   * mounted together and a label may only point at one control.
   */
  idPrefix,
  values,
  errors,
  disabled,
  onChange,
}: {
  idPrefix: string;
  values: MunicipalityFormValues;
  errors: Partial<MunicipalityFormValues>;
  disabled: boolean;
  onChange: (field: MunicipalityField, value: string) => void;
}) {
  return (
    <FieldGroup>
      {MUNICIPALITY_FIELDS.map((field) => {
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
