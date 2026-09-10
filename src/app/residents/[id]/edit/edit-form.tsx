"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type { ResidentPayload } from "@/app/api/residents/payload";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { FieldError } from "@/components/ui/field";
import { apiFetch } from "@/lib/api/fetch";
import {
  updateResidentInput,
  type ResidentField,
  type UpdateResidentInput,
} from "@/modules/residents/contract";

import { ResidentFieldInputs } from "../../resident-fields";
import {
  changedResidentFields,
  fieldMessages,
  formLevelMessage,
  reportWriteFailure,
  residentFormValues,
  submittedValues,
  type ResidentFieldErrors,
  type ResidentFormValues,
} from "../../resident-form";

/**
 * §39's fields again, filled in, and a save that sends only what moved
 * (PRD §38, §39, §46; #74).
 *
 * The same inputs as the registration form, from the same
 * `../../resident-fields`, so a correction is made in the form the record was
 * filed on. What differs is what leaves the browser: `changedResidentFields`
 * reduces the form to the fields a clerk actually touched, and that subset is
 * the `PATCH` body. A field nobody touched is not in the request, so the
 * column keeps its value — which is what makes "an edit is a patch" true of
 * the wire rather than only of the handler.
 *
 * There is no barangay, no municipality and no resident code among the inputs,
 * because the groups are iterated from the contract and the contract has no
 * key for any of them (§14, §22.1, ADR-0003). The code is on the page above
 * this card, as the immutable thing it is.
 *
 * The browser parses `updateResidentInput`, which is the schema the route
 * parses — the same object, partialised once in the contract rather than
 * restated here. So a refusal lands on the offending input with everything
 * else still typed, exactly as it does on registration (§85). It is a courtesy
 * and not the check: the route validates again, because the server enforces
 * independently of the UI (CODING_STANDARDS 1.6, §63).
 *
 * Submit and pending state are the component's own, which is ADR-0001's
 * consequence of writing through `/api/*` rather than a Server Action.
 *
 * Saving without having changed anything is answered here rather than sent:
 * the route refuses an empty patch too (§85), but a round trip to be told
 * nothing happened is a worse answer than the form knowing. It is not a field
 * error — no input is to blame — so it sits under the button, where the
 * failure of the *action* belongs.
 */

export function EditResidentForm({ resident }: { resident: ResidentPayload }) {
  const router = useRouter();
  const initial = residentFormValues(resident);
  const [values, setValues] = useState<ResidentFormValues>(initial);
  const [errors, setErrors] = useState<ResidentFieldErrors>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const changed = changedResidentFields(initial, values);
    const parsed = updateResidentInput.safeParse(submittedValues(changed));

    if (!parsed.success) {
      setErrors(fieldMessages(parsed.error));
      // The empty patch is the one refusal the contract raises with no field
      // path, so it has no input to land on and would otherwise vanish. Its
      // wording is the contract's own rather than a second copy here — the
      // route refuses an empty patch too, and a form and a handler disagreeing
      // about why is the drift #74 warns about.
      setRefusal(formLevelMessage(parsed.error));

      return;
    }

    setErrors({});
    setRefusal(null);

    startTransition(async () => {
      const result = await apiFetch<ResidentPayload>(`/api/residents/${resident.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data satisfies UpdateResidentInput),
      });

      if (!result.ok) {
        reportWriteFailure(result.error, setErrors);

        return;
      }

      // Back to the record, which is where the correction is legible — and
      // `refresh()` first, because the resident's page is a server component
      // whose cached read the save has just invalidated (ADR-0004). Without
      // it the client router could answer the navigation from the entry the
      // edit replaced.
      router.refresh();
      router.push(`/residents/${resident.id}`);
    });
  };

  const change = (field: ResidentField, value: string) =>
    setValues((current) => ({ ...current, [field]: value }));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Resident details</CardTitle>
        <CardDescription>
          Only what you change is saved. The resident code, the barangay and
          the municipality are not editable.
        </CardDescription>
      </CardHeader>
      <form onSubmit={submit}>
        <CardContent>
          <ResidentFieldInputs
            values={values}
            errors={errors}
            disabled={pending}
            onChange={change}
          />
        </CardContent>
        <CardFooter className="mt-8 flex-col items-start gap-2">
          <Button type="submit" disabled={pending}>
            {pending ? "Saving…" : "Save changes"}
          </Button>
          {refusal === null ? null : <FieldError>{refusal}</FieldError>}
        </CardFooter>
      </form>
    </Card>
  );
}
