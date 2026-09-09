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
  BRANDING_FORM_FIELDS,
  type BrandingFormErrors,
  type BrandingFormField,
  type BrandingFormValues,
} from "./form";

/**
 * §19's branding details as inputs (stories 1, 4, 5, 7).
 *
 * Iterated from `BRANDING_FORM_FIELDS`, so a field added to the contract shows
 * up here rather than being silently uneditable — which is the failure mode a
 * hand-written list of six inputs has.
 *
 * A colour is a text input and not `<input type="color">`. The native picker
 * has no empty state: it accepts only `#rrggbb`, reports one whether or not it
 * has been touched, and a browser sanitizes anything else to black — so an
 * emptied colour, which the contract accepts and reads as "use the platform's"
 * (§64.1), could not be spelled through it, and the swatch would show black
 * for "no colour chosen". The preview beside the form is what an administrator
 * judges a colour by (story 6), which is the job a swatch would have done
 * badly.
 *
 * Built with shadcn's `field`, not `form`: the registry's `form` entry is an
 * empty deprecation stub and Phase 1 committed `field` in its place
 * (CODING_STANDARDS 6.1).
 */

type FieldCopy = {
  readonly label: string;
  readonly placeholder: string;
  readonly description?: string;
};

/**
 * The copy for each input. The placeholders spell no colour out: a literal hex
 * here would be a colour the code decided rather than the municipality
 * (CODING_STANDARDS 6.2), and `tests/unit/colour-literals.test.ts` fails the
 * build over one.
 */
const COPY: Readonly<Record<BrandingFormField, FieldCopy>> = {
  appName: {
    label: "Application name",
    placeholder: "San Roque Municipal Information System",
    description:
      "What staff see instead of the platform's name. Your municipality's name is used if you leave this empty.",
  },
  headerText: {
    label: "Header text",
    placeholder: "Serving the people of San Roque",
    description: "One line, beside the seal at the top of every page.",
  },
  footerText: {
    label: "Footer text",
    placeholder: "Local Government Unit of San Roque",
    description: "The notices you are required to display. Left out entirely when empty.",
  },
  primaryColor: {
    label: "Primary colour",
    placeholder: "#RRGGBB",
    description: "Buttons, links and the focus ring. Six hex digits, or empty for the platform's.",
  },
  secondaryColor: {
    label: "Secondary colour",
    placeholder: "#RRGGBB",
  },
  accentColor: {
    label: "Accent colour",
    placeholder: "#RRGGBB",
  },
};

export function BrandingFieldInputs({
  values,
  errors,
  disabled,
  onChange,
}: {
  values: BrandingFormValues;
  errors: BrandingFormErrors;
  disabled: boolean;
  onChange: (field: BrandingFormField, value: string) => void;
}) {
  return (
    <FieldGroup>
      {BRANDING_FORM_FIELDS.map((field) => {
        const copy = COPY[field];
        const id = `branding-${field}`;
        const invalid = errors[field] !== undefined;

        return (
          <Field key={field} data-invalid={invalid}>
            <FieldLabel htmlFor={id}>{copy.label}</FieldLabel>
            <Input
              id={id}
              name={field}
              value={values[field]}
              placeholder={copy.placeholder}
              aria-invalid={invalid}
              disabled={disabled}
              onChange={(event) => onChange(field, event.target.value)}
            />
            {copy.description === undefined ? null : (
              <FieldDescription>{copy.description}</FieldDescription>
            )}
            <FieldError>{errors[field]}</FieldError>
          </Field>
        );
      })}
    </FieldGroup>
  );
}
