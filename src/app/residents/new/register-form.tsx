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
import { apiFetch } from "@/lib/api/fetch";
import {
  registerResidentInput,
  type RegisterResidentInput,
  type ResidentField,
} from "@/modules/residents/contract";

import {
  EMPTY_RESIDENT_VALUES,
  ResidentFieldInputs,
  fieldMessages,
  reportWriteFailure,
  type ResidentFieldErrors,
  type ResidentFormValues,
} from "./resident-fields";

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
 */

/**
 * The form's strings as the contract's values.
 *
 * Every input is a string because that is what an `<input>` holds; the
 * contract turns the blank ones into `null` and refuses the required ones. The
 * two selects are sent as `undefined` when untouched rather than as `""`, so
 * the refusal a clerk sees is "choose a sex" rather than "expected MALE,
 * received empty string".
 */
function submitted(values: ResidentFormValues): Record<string, unknown> {
  return {
    ...values,
    sex: values.sex === "" ? undefined : values.sex,
    civilStatus: values.civilStatus === "" ? undefined : values.civilStatus,
  };
}

export function RegisterResidentForm() {
  const router = useRouter();
  const [values, setValues] = useState<ResidentFormValues>(EMPTY_RESIDENT_VALUES);
  const [errors, setErrors] = useState<ResidentFieldErrors>({});
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = registerResidentInput.safeParse(submitted(values));

    if (!parsed.success) {
      setErrors(fieldMessages(parsed.error));

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<ResidentPayload>("/api/residents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data satisfies RegisterResidentInput),
      });

      if (!result.ok) {
        reportWriteFailure(result.error, setErrors);

        return;
      }

      // The resident's own page, which is where the allocated code is. No
      // toast: the destination says more than a message over a blank form
      // would, and the navigation is the confirmation.
      router.push(`/residents/${result.data.id}`);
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
        <CardFooter className="mt-8">
          <Button type="submit" disabled={pending}>
            {pending ? "Registering…" : "Register resident"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}
