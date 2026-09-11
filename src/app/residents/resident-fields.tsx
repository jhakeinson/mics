"use client";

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
import {
  CIVIL_STATUSES,
  RESIDENT_ADDRESS_FIELDS,
  RESIDENT_CONTACT_FIELDS,
  RESIDENT_IDENTITY_FIELDS,
  RESIDENT_SEXES,
  type ResidentField,
} from "@/modules/residents/contract";

import { CIVIL_STATUS_LABELS, RESIDENT_FIELD_LABELS, SEX_LABELS } from "./labels";
import type { ResidentFieldErrors, ResidentFormValues } from "./resident-form";

/**
 * §39's fields as inputs, in the three groups §39 itself uses.
 *
 * A file of its own, one level above both forms that render it, because
 * registration (#73) and editing (#74) ask for the same fields in the same
 * order and a second copy would be the copy that drifts from the contract —
 * the groups below are iterated from `@/modules/residents/contract`, so a
 * field added to §39 is added once and appears on both.
 *
 * The inputs and their copy, and nothing else: what a record looks like as
 * form strings, which of them changed, and how a refusal lands on one are
 * `./resident-form.ts`'s, because they are pure and this file is not
 * (CODING_STANDARDS 8.1).
 *
 * There is no barangay input and no municipality input, and that is not an
 * omission: neither contract has a field for either, so there is nothing here
 * to render (§14, §22.1). Nor is there one for `residentCode`, which is
 * immutable after allocation (ADR-0003) — an edit form built from these groups
 * cannot offer any of the three, because the groups are the contract's own
 * field list. What the registration form shows instead is a statement of where
 * the record will be filed — see `./new/register-form.tsx`.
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

/**
 * The label is `../labels`'s and the rest is this file's, which is the split
 * #96 needed: §53's merge screen is a server component and names the same
 * fourteen fields, so what a field is *called* moved to the pure labels module
 * both can import, while the placeholder, the description and the control kind
 * stayed here because they are about entering a value rather than reading one.
 */
const COPY: Record<ResidentField, FieldCopy> = {
  firstName: {
    label: RESIDENT_FIELD_LABELS.firstName,
    placeholder: "Juan",
    required: true,
  },
  middleName: { label: RESIDENT_FIELD_LABELS.middleName, placeholder: "Santos" },
  lastName: {
    label: RESIDENT_FIELD_LABELS.lastName,
    placeholder: "Dela Cruz",
    required: true,
  },
  suffix: {
    label: RESIDENT_FIELD_LABELS.suffix,
    placeholder: "Jr.",
    description: "Jr., Sr., III — leave blank if there is none.",
  },
  dateOfBirth: {
    label: RESIDENT_FIELD_LABELS.dateOfBirth,
    kind: "date",
    required: true,
    description: "Age and senior or minor status are worked out from this.",
  },
  sex: {
    label: RESIDENT_FIELD_LABELS.sex,
    kind: "select",
    options: SEX_OPTIONS,
    required: true,
  },
  civilStatus: {
    label: RESIDENT_FIELD_LABELS.civilStatus,
    kind: "select",
    options: CIVIL_STATUS_OPTIONS,
    required: true,
  },
  citizenship: {
    label: RESIDENT_FIELD_LABELS.citizenship,
    placeholder: "Filipino",
    description: "Left blank, this is recorded as Filipino.",
  },
  purokSitio: { label: RESIDENT_FIELD_LABELS.purokSitio, placeholder: "Purok 3" },
  houseNumber: { label: RESIDENT_FIELD_LABELS.houseNumber, placeholder: "12-A" },
  street: { label: RESIDENT_FIELD_LABELS.street, placeholder: "Rizal Street" },
  additionalAddress: {
    label: RESIDENT_FIELD_LABELS.additionalAddress,
    placeholder: "Beside the covered court",
  },
  mobileNumber: {
    label: RESIDENT_FIELD_LABELS.mobileNumber,
    kind: "tel",
    placeholder: "0917 123 4567",
    description: "Optional. Only staff who maintain records can see it.",
  },
  email: {
    label: RESIDENT_FIELD_LABELS.email,
    kind: "email",
    placeholder: "juan@example.com",
  },
};

/** The three groups, with the heading each one carries on the form (§39). */
export const RESIDENT_FIELD_GROUPS = [
  { legend: "Identity", fields: RESIDENT_IDENTITY_FIELDS },
  { legend: "Address", fields: RESIDENT_ADDRESS_FIELDS },
  { legend: "Contact (optional)", fields: RESIDENT_CONTACT_FIELDS },
] as const;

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
