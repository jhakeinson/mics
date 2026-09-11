"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type {
  PossibleDuplicatePayload,
  ResidentRegistrationPayload,
} from "@/app/api/residents/payload";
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

import { DuplicateDialog } from "../duplicate-dialog";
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
 * page (PRD §38, §39, §42, §43, §45; #73, #92, #93).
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
 * having written nothing. §43's dialog is what that answer becomes, and it is
 * `../duplicate-dialog.tsx` rather than markup here — #94 renders the same
 * dialog on the edit form. What this component contributes is the submission
 * either choice leads to.
 *
 * **The two submissions are one function, called twice.** "This is a different
 * person" is the same `POST` with the candidates the clerk was actually shown
 * named in `acknowledgedDuplicates`, which is what closes the window between
 * them: a colleague can register a matching resident while the dialog is open,
 * and a blanket confirmation would save past a warning nobody ever read. An
 * unacknowledged candidate re-raises the dialog, and this component handles
 * that by simply storing whatever the second answer carried
 * (`@/modules/duplicates/contract`).
 *
 * **Nothing here clears the form.** The values are this component's state and
 * no path through it resets them: a cancelled dialog is a closed dialog, a
 * refused write is a message under the button, and the only thing that ends
 * the form is a navigation to the record that was written (§7's story 6).
 */

/**
 * A registration the route answered with candidates instead of a record.
 *
 * The parsed input travels with them rather than being re-read from the
 * inputs when the clerk proceeds. The candidates were raised *about these
 * values*, so the dialog prints them and the second submission sends them —
 * re-parsing the form would be a different registration wearing the first
 * one's warning, however unreachable that is behind a modal dialog.
 */
type DuplicateWarning = {
  readonly input: RegisterResidentInput;
  readonly candidates: readonly PossibleDuplicatePayload[];
};

export function RegisterResidentForm() {
  const router = useRouter();
  const [values, setValues] = useState<ResidentFormValues>(EMPTY_RESIDENT_VALUES);
  const [errors, setErrors] = useState<ResidentFieldErrors>({});
  const [warning, setWarning] = useState<DuplicateWarning | null>(null);
  const [pending, startTransition] = useTransition();

  /**
   * One registration attempt: the details, and the candidates the clerk has
   * seen and judged to be other people.
   *
   * Empty on the first attempt — which is the ordinary registration body it
   * has always been, and the only body a municipality without the capability
   * ever sends (`duplicateConfirmation` defaults it).
   */
  const save = (input: RegisterResidentInput, acknowledged: readonly string[]) => {
    // Here rather than at the one call site that parses, so the dialog's
    // *proceed* clears a previous refusal too: a message under an input the
    // clerk has not touched since is a message about a request that is no
    // longer being made (§85).
    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<ResidentRegistrationPayload>("/api/residents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // §39's details and §45's confirmation in one body, parsed by the
        // route through two schemas that own disjoint keys — neither can be
        // used to smuggle the other's fields (`duplicateConfirmation`).
        body: JSON.stringify({ ...input, acknowledgedDuplicates: acknowledged }),
      });

      if (!result.ok) {
        // The dialog closes so the refusal is readable against the input it
        // blames; the values it was about are untouched (§85).
        setWarning(null);
        reportWriteFailure(result.error, setErrors);

        return;
      }

      if (result.data.outcome === "DUPLICATES_FOUND") {
        // Nothing was saved. Whatever came back is what the dialog now shows,
        // including on the second answer: a candidate raised between the two
        // submissions was never acknowledged and is a warning in its own
        // right.
        setWarning({ input, candidates: result.data.candidates });

        return;
      }

      // The resident's own page, which is where the allocated code is. No
      // toast: the destination says more than a message over a blank form
      // would, and the navigation is the confirmation.
      router.push(`/residents/${result.data.resident.id}`);
    });
  };

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = registerResidentInput.safeParse(submittedValues(values));

    if (!parsed.success) {
      setErrors(fieldMessages(parsed.error));

      return;
    }

    save(parsed.data, []);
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
        </CardFooter>
      </form>
      {/*
        Outside the `<form>`, so the dialog's own buttons cannot submit it, and
        rendered from the warning rather than in place of the inputs — which is
        what makes *Cancel* free: the fields are still mounted behind it,
        holding everything that was typed.
      */}
      {warning === null ? null : (
        <DuplicateDialog
          entered={warning.input}
          candidates={warning.candidates}
          pending={pending}
          pendingLabel="Registering…"
          onProceed={() =>
            save(
              warning.input,
              warning.candidates.map((candidate) => candidate.resident.id),
            )
          }
          onCancel={() => setWarning(null)}
        />
      )}
    </Card>
  );
}
