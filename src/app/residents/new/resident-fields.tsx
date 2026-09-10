"use client";

import type { ZodError } from "zod";

import { reportWriteFailure as reportFieldedFailure } from "@/components/failure/field-errors";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ApiErrorPayload } from "@/lib/errors/contract";
import {
  CIVIL_STATUSES,
  isResidentField,
  RESIDENT_ADDRESS_FIELDS,
  RESIDENT_CONTACT_FIELDS,
  RESIDENT_IDENTITY_FIELDS,
  RESIDENT_SEXES,
  type ResidentField,
} from "@/modules/residents/contract";

import { CIVIL_STATUS_LABELS, SEX_LABELS } from "../labels";

/**
 * §39's fields as inputs, in the three groups §39 itself uses.
 *
 * A file of its own rather than inline in the form, because Phase 6's edit
 * slice asks for the same fields in the same order and a second copy would be
 * the copy that drifts from the contract — the groups below are iterated from
 * `@/modules/residents/contract`, so a field added to §39 is added once.
 *
 * There is no barangay input and no municipality input, and that is not an
 * omission: the contract has no field for either, so there is nothing here to
 * render (§14, §22.1). What the form shows instead is a statement of where the
 * record will be filed — see `./register-form.tsx`.
 *
 * Built with shadcn's `field`, not `form`: the registry's `form` entry is an
 * empty deprecation stub and Phase 1 committed `field` in its place
 * (CODING_STANDARDS 6.1).
 */

/** One choice in a select: the value the contract accepts, and its label. */
type FieldOption = { value: string; label: string };

/** How one input presents itself. `kind` picks the control; the default is text. */
type FieldCopy = {
  label: string;
  kind?: "text" | "date" | "email" | "tel" | "select";
  /**
   * Present exactly when `kind` is `"select"`, and carrying its own labels —
   * so rendering an option is reading a pair rather than asking which field
   * this is and casting into the matching map. A third select is then one more
   * entry here and no new branch anywhere.
   */
  options?: readonly FieldOption[];
  placeholder?: string;
  description?: string;
  /** Shown on the label, because §39 requires only five of these. */
  required?: boolean;
};

/** The value sets as options, from the contract's tuples and `../labels`. */
const SEX_OPTIONS: readonly FieldOption[] = RESIDENT_SEXES.map((value) => ({
  value,
  label: SEX_LABELS[value],
}));

const CIVIL_STATUS_OPTIONS: readonly FieldOption[] = CIVIL_STATUSES.map((value) => ({
  value,
  label: CIVIL_STATUS_LABELS[value],
}));

const COPY: Record<ResidentField, FieldCopy> = {
  firstName: { label: "First name", placeholder: "Juan", required: true },
  middleName: { label: "Middle name", placeholder: "Santos" },
  lastName: { label: "Last name", placeholder: "Dela Cruz", required: true },
  suffix: {
    label: "Suffix",
    placeholder: "Jr.",
    description: "Jr., Sr., III — leave blank if there is none.",
  },
  dateOfBirth: {
    label: "Date of birth",
    kind: "date",
    required: true,
    description: "Age and senior or minor status are worked out from this.",
  },
  sex: {
    label: "Sex",
    kind: "select",
    options: SEX_OPTIONS,
    required: true,
  },
  civilStatus: {
    label: "Civil status",
    kind: "select",
    options: CIVIL_STATUS_OPTIONS,
    required: true,
  },
  citizenship: {
    label: "Citizenship",
    placeholder: "Filipino",
    description: "Left blank, this is recorded as Filipino.",
  },
  purokSitio: { label: "Purok / Sitio", placeholder: "Purok 3" },
  houseNumber: { label: "House number", placeholder: "12-A" },
  street: { label: "Street", placeholder: "Rizal Street" },
  additionalAddress: {
    label: "Additional address information",
    placeholder: "Beside the covered court",
  },
  mobileNumber: {
    label: "Mobile number",
    kind: "tel",
    placeholder: "0917 123 4567",
    description: "Optional. Only staff who maintain records can see it.",
  },
  email: { label: "Email", kind: "email", placeholder: "juan@example.com" },
};

/** The three groups, with the heading each one carries on the form (§39). */
export const RESIDENT_FIELD_GROUPS = [
  { legend: "Identity", fields: RESIDENT_IDENTITY_FIELDS },
  { legend: "Address", fields: RESIDENT_ADDRESS_FIELDS },
  { legend: "Contact (optional)", fields: RESIDENT_CONTACT_FIELDS },
] as const;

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

export type ResidentFieldErrors = Partial<ResidentFormValues>;

/**
 * A zod failure as one message per input.
 *
 * An issue with no field path belongs to no input and has nowhere to be shown;
 * the route validates the same schema, so this is not the only thing standing
 * between a bad body and the database (CODING_STANDARDS 1.6, §63).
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

export function ResidentFieldInputs({
  values,
  errors,
  disabled,
  onChange,
}: {
  values: ResidentFormValues;
  errors: ResidentFieldErrors;
  disabled: boolean;
  onChange: (field: ResidentField, value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-10">
      {RESIDENT_FIELD_GROUPS.map((group) => (
        <fieldset key={group.legend} className="flex flex-col gap-4">
          <legend className="text-sm font-semibold text-foreground">
            {group.legend}
          </legend>
          <FieldGroup>
            {group.fields.map((field) => {
              const copy = COPY[field];
              const id = `resident-${field}`;
              const invalid = errors[field] !== undefined;

              return (
                <Field key={field} data-invalid={invalid || undefined}>
                  <FieldLabel htmlFor={id}>
                    {copy.label}
                    {copy.required ? null : (
                      <span className="text-muted-foreground"> (optional)</span>
                    )}
                  </FieldLabel>
                  {copy.kind === "select" ? (
                    <Select
                      value={values[field]}
                      onValueChange={(value) => onChange(field, value)}
                      disabled={disabled}
                    >
                      <SelectTrigger id={id} aria-invalid={invalid}>
                        <SelectValue placeholder="Choose one" />
                      </SelectTrigger>
                      <SelectContent>
                        {copy.options?.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Input
                      id={id}
                      name={field}
                      type={copy.kind ?? "text"}
                      value={values[field]}
                      placeholder={copy.placeholder}
                      aria-invalid={invalid}
                      disabled={disabled}
                      onChange={(event) => onChange(field, event.target.value)}
                    />
                  )}
                  {copy.description === undefined ? null : (
                    <FieldDescription>{copy.description}</FieldDescription>
                  )}
                  <FieldError>{errors[field]}</FieldError>
                </Field>
              );
            })}
          </FieldGroup>
        </fieldset>
      ))}
    </div>
  );
}
