"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { MunicipalityPayload } from "@/app/api/municipalities/payload";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api/fetch";
import {
  createMunicipalityInput,
  CREATE_MUNICIPALITY_FIELDS,
  type CreateMunicipalityField,
} from "@/modules/municipalities";

/**
 * Onboarding a tenant without a deployment (PRD §57).
 *
 * Built with shadcn's `field`, not `form`: the registry's `form` entry is an
 * empty deprecation stub and Phase 1 committed `field` in its place
 * (CODING_STANDARDS 6.1). Submit and pending state are the component's own,
 * which is ADR-0001's consequence of writing through `/api/*` rather than a
 * Server Action — there is no `useActionState` to get them from.
 *
 * The browser parses the same zod contract the route parses, so a typo is
 * caught before a request. It is a courtesy and not the check: the route
 * validates again, because the server enforces independently of the UI
 * (CODING_STANDARDS 1.6, §63).
 */

const LABELS: Record<CreateMunicipalityField, string> = {
  name: "Name",
  province: "Province",
  region: "Region",
  psgcCode: "PSGC code",
};

const DESCRIPTIONS: Partial<Record<CreateMunicipalityField, string>> = {
  psgcCode: "The Philippine Standard Geographic Code — nine or ten digits.",
};

const PLACEHOLDERS: Record<CreateMunicipalityField, string> = {
  name: "Municipality of San Roque",
  province: "Northern Samar",
  region: "Region VIII (Eastern Visayas)",
  psgcCode: "0484822000",
};

type FormValues = Record<CreateMunicipalityField, string>;

const EMPTY: FormValues = { name: "", province: "", region: "", psgcCode: "" };

export function CreateMunicipalityForm({
  onProvisioned,
}: {
  /** Hands the caller whichever state ADR-0005 left the new row in. */
  onProvisioned: (municipality: MunicipalityPayload) => void;
}) {
  const [values, setValues] = useState<FormValues>(EMPTY);
  const [errors, setErrors] = useState<Partial<FormValues>>({});
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = createMunicipalityInput.safeParse(values);

    if (!parsed.success) {
      setErrors(
        Object.fromEntries(
          parsed.error.issues.map((issue) => [issue.path[0], issue.message]),
        ),
      );

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<MunicipalityPayload>("/api/municipalities", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data),
      });

      if (!result.ok) {
        toast.error(result.error.message, {
          description: `Reference ${result.error.correlationId}`,
        });

        return;
      }

      onProvisioned(result.data);
      setValues(EMPTY);

      if (result.data.status === "ACTIVE") {
        toast.success(`${result.data.name} is active.`);
      } else {
        // ADR-0005's visible intermediate state, said out loud: the row exists
        // and is in the list, and the retry beside it is what finishes it.
        toast.warning(`${result.data.name} was created but is not finished.`, {
          description: "Its organization could not be created. Retry it from the list.",
        });
      }
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Add a municipality</CardTitle>
        <CardDescription>
          It becomes usable as soon as its organization exists.
        </CardDescription>
      </CardHeader>
      <form onSubmit={submit}>
        <CardContent>
          <FieldGroup>
            {CREATE_MUNICIPALITY_FIELDS.map((field) => (
              <Field key={field} data-invalid={errors[field] !== undefined}>
                <FieldLabel htmlFor={field}>{LABELS[field]}</FieldLabel>
                <Input
                  id={field}
                  name={field}
                  value={values[field]}
                  placeholder={PLACEHOLDERS[field]}
                  aria-invalid={errors[field] !== undefined}
                  disabled={pending}
                  onChange={(event) =>
                    setValues((current) => ({ ...current, [field]: event.target.value }))
                  }
                />
                {DESCRIPTIONS[field] === undefined ? null : (
                  <FieldDescription>{DESCRIPTIONS[field]}</FieldDescription>
                )}
                <FieldError>{errors[field]}</FieldError>
              </Field>
            ))}
          </FieldGroup>
        </CardContent>
        <CardFooter className="mt-6">
          <Button type="submit" disabled={pending}>
            {pending ? "Creating…" : "Create municipality"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}
