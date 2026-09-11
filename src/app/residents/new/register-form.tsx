"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type { ResidentRegistrationPayload } from "@/app/api/residents/payload";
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
  registerResidentInput,
  type RegisterResidentInput,
  type ResidentField,
} from "@/modules/residents/contract";

import { ResidentFieldInputs } from "../resident-fields";
import {
  EMPTY_RESIDENT_VALUES,
  fieldMessages,
  reportWriteFailure,
  submittedValues,
  type ResidentFieldErrors,
  type ResidentFormValues,
} from "../resident-form";

/**
 * §45's form: identity, address and optional contact, then the resident's own
 * page (PRD §38, §39, §45; #73).
 *
 * Submit and pending state are the component's own, which is ADR-0001's
 * consequence of writing through `/api/*` rather than a Server Action — there
 * is no `useActionState` to get them from.
 *
 * The browser parses the same zod contract the route parses, so a mistake is
 * caught before a request and comes back as a message against the offending
 * input with everything else still typed. It is a courtesy and not the check:
 * the route validates again, because the server enforces independently of the
 * UI (CODING_STANDARDS 1.6, §63).
 *
 * On success the clerk is navigated to the resident's own page rather than
 * shown a toast over an emptied form. That is what #73 asks for, and it is
 * also the only place the allocated `resident_code` can be read — the number
 * they will quote on paper (ADR-0003, §43).
 *
 * **A registration has a second ending since #92**: with `duplicate_detection`
 * on, the route can answer with §42's possible matches instead of a record,
 * having written nothing. §43's dialog — the three choices, the existing
 * record's details, the reasons — is **#93's** and is not here. What is here
 * is the honest minimum until it lands: the save did not happen, the form
 * keeps everything the clerk typed (§7's story 6), and they are told why. It
 * is reachable only for a municipality that has switched the capability on,
 * which defaults off.
 */

export function RegisterResidentForm() {
  const router = useRouter();
  const [values, setValues] = useState<ResidentFormValues>(EMPTY_RESIDENT_VALUES);
  const [errors, setErrors] = useState<ResidentFieldErrors>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = registerResidentInput.safeParse(submittedValues(values));

    if (!parsed.success) {
      setErrors(fieldMessages(parsed.error));

      return;
    }

    setErrors({});
    setRefusal(null);

    startTransition(async () => {
      const result = await apiFetch<ResidentRegistrationPayload>("/api/residents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data satisfies RegisterResidentInput),
      });

      if (!result.ok) {
        reportWriteFailure(result.error, setErrors);

        return;
      }

      if (result.data.outcome === "DUPLICATES_FOUND") {
        // #93 replaces this with §43's dialog. Until it does, the one thing
        // this must not do is navigate or clear: nothing was saved, and the
        // clerk's typing is still the only copy of it.
        setRefusal(
          `This may already be registered — ${result.data.candidates.length} possible match${
            result.data.candidates.length === 1 ? "" : "es"
          } found. Check the registry before saving.`,
        );

        return;
      }

      // The resident's own page, which is where the allocated code is. No
      // toast: the destination says more than a message over a blank form
      // would, and the navigation is the confirmation.
      router.push(`/residents/${result.data.resident.id}`);
    });
  };

  const change = (field: ResidentField, value: string) =>
    setValues((current) => ({ ...current, [field]: value }));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Resident details</CardTitle>
        <CardDescription>
          Only the first name, last name, date of birth, sex and civil status
          are required. Everything else can be added later.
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
            {pending ? "Registering…" : "Register resident"}
          </Button>
          {refusal === null ? null : <FieldError>{refusal}</FieldError>}
        </CardFooter>
      </form>
    </Card>
  );
}
