"use client";

import { useState, useTransition } from "react";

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
import { apiFetch } from "@/lib/api/fetch";
import { createMunicipalityInput } from "@/modules/municipalities/contract";

import {
  EMPTY_MUNICIPALITY_VALUES,
  fieldMessages,
  MunicipalityFieldInputs,
  type MunicipalityFormValues,
} from "./municipality-fields";
import { reportProvisioningOutcome } from "./outcome";

/**
 * Onboarding a tenant without a deployment (PRD §57).
 *
 * Submit and pending state are the component's own, which is ADR-0001's
 * consequence of writing through `/api/*` rather than a Server Action — there
 * is no `useActionState` to get them from.
 *
 * The browser parses the same zod contract the route parses, so a typo is
 * caught before a request. It is a courtesy and not the check: the route
 * validates again, because the server enforces independently of the UI
 * (CODING_STANDARDS 1.6, §63).
 */
export function CreateMunicipalityForm({
  onProvisioned,
}: {
  /** Hands the caller whichever state ADR-0005 left the new row in. */
  onProvisioned: (municipality: MunicipalityPayload) => void;
}) {
  const [values, setValues] = useState<MunicipalityFormValues>(EMPTY_MUNICIPALITY_VALUES);
  const [errors, setErrors] = useState<Partial<MunicipalityFormValues>>({});
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = createMunicipalityInput.safeParse(values);

    if (!parsed.success) {
      setErrors(fieldMessages(parsed.error));

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<MunicipalityPayload>("/api/municipalities", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data),
      });

      const municipality = reportProvisioningOutcome(
        result,
        // ADR-0005's visible intermediate state, said out loud: the row exists
        // and is in the list, and the retry beside it is what finishes it.
        "Its organization could not be created. Retry it from the list.",
      );

      if (municipality === null) {
        return;
      }

      onProvisioned(municipality);
      setValues(EMPTY_MUNICIPALITY_VALUES);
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
          <MunicipalityFieldInputs
            idPrefix="create"
            values={values}
            errors={errors}
            disabled={pending}
            onChange={(field, value) =>
              setValues((current) => ({ ...current, [field]: value }))
            }
          />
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
