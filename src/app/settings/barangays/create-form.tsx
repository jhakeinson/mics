"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { BarangayPayload } from "@/app/api/barangays/payload";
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
import { createBarangayInput } from "@/modules/barangays/contract";

import {
  BarangayFieldInputs,
  EMPTY_BARANGAY_VALUES,
  fieldMessages,
  reportWriteFailure,
  type BarangayFieldErrors,
  type BarangayFormValues,
} from "./barangay-fields";

/**
 * Adding a barangay, so records can be attributed to it (PRD §55).
 *
 * Submit and pending state are the component's own, which is ADR-0001's
 * consequence of writing through `/api/*` rather than a Server Action — there
 * is no `useActionState` to get them from.
 *
 * The browser parses the same zod contract the route parses, so a typo is
 * caught before a request. It is a courtesy and not the check: the route
 * validates again, because the server enforces independently of the UI
 * (CODING_STANDARDS 1.6, §63).
 *
 * The one refusal the browser cannot produce for itself is §60's — a name this
 * municipality already uses is only knowable from the table's constraint — so
 * it comes back as a field-level answer and lands on the name input, with the
 * values left as the administrator typed them so the correction is one edit
 * rather than a re-entry (§85).
 */
export function CreateBarangayForm({
  onCreated,
}: {
  onCreated: (barangay: BarangayPayload) => void;
}) {
  const [values, setValues] = useState<BarangayFormValues>(
    EMPTY_BARANGAY_VALUES,
  );
  const [errors, setErrors] = useState<BarangayFieldErrors>({});
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = createBarangayInput.safeParse(values);

    if (!parsed.success) {
      setErrors(fieldMessages(parsed.error));

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<BarangayPayload>("/api/barangays", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data),
      });

      if (!result.ok) {
        reportWriteFailure(result.error, setErrors);

        return;
      }

      toast.success(`${result.data.name} is added.`, {
        description: "Records can now be attributed to it.",
      });
      onCreated(result.data);
      setValues(EMPTY_BARANGAY_VALUES);
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Add a barangay</CardTitle>
        <CardDescription>
          It starts accepting records straight away.
        </CardDescription>
      </CardHeader>
      <form onSubmit={submit}>
        <CardContent>
          <BarangayFieldInputs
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
            {pending ? "Adding…" : "Add barangay"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}
