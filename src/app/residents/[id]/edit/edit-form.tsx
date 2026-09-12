"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type {
  PossibleDuplicatePayload,
  ResidentPayload,
  ResidentUpdatePayload,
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
import { FieldError } from "@/components/ui/field";
import { apiFetch } from "@/lib/api/fetch";
import {
  updateResidentInput,
  type ResidentField,
  type UpdateResidentInput,
} from "@/modules/residents/contract";

import {
  DuplicateDialog,
  type DuplicateSubjectDetails,
} from "../../duplicate-dialog";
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
 *
 * **A correction has a second ending since #94**: with `duplicate_detection`
 * on, a patch that makes this record look like somebody already in the registry
 * is answered with §42's possible matches instead of the record, having written
 * nothing. That is the registration's second ending, and this form answers it
 * with the registration's dialog — `../../duplicate-dialog.tsx`, the same
 * component with the same three choices, which is the whole of what #94 asked
 * for on this surface.
 *
 * **The two submissions are one function, called twice**, as they are on the
 * registration form: "this is a different person" is the same `PATCH` with the
 * candidates the clerk was actually shown named in `acknowledgedDuplicates`. A
 * colleague can correct a matching record while the dialog is open, and a
 * blanket confirmation would save past a warning nobody read; an
 * unacknowledged candidate re-raises the dialog instead.
 *
 * **Cancelling keeps the correction.** The dialog renders beside the inputs
 * rather than in place of them and `values` is this component's state, so
 * closing it leaves every edited field exactly as it was typed — the same
 * property §7's story 6 asks of the registration form, and the reason nothing
 * here resets `values` or navigates on a warning.
 *
 * **What the dialog prints as "what you entered" is the whole form, not the
 * patch.** A clerk correcting only an address sends no name at all, and §43's
 * comparison has to show the record they have on screen against the record it
 * may already be.
 */

/**
 * A correction the route answered with candidates instead of the record.
 *
 * The parsed patch travels with them rather than being recomputed when the
 * clerk proceeds: the candidates were raised *about this patch*, and re-reading
 * the inputs would be a different correction wearing the first one's warning,
 * however unreachable that is behind a modal dialog.
 *
 * `entered` is the merged record the patch describes rather than the patch
 * itself, because that is what §43 compares against — see the component's note
 * above.
 */
type DuplicateWarning = {
  readonly patch: UpdateResidentInput;
  readonly entered: DuplicateSubjectDetails;
  readonly candidates: readonly PossibleDuplicatePayload[];
};

export function EditResidentForm({ resident }: { resident: ResidentPayload }) {
  const router = useRouter();
  const initial = residentFormValues(resident);
  const [values, setValues] = useState<ResidentFormValues>(initial);
  const [errors, setErrors] = useState<ResidentFieldErrors>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const [warning, setWarning] = useState<DuplicateWarning | null>(null);
  const [pending, startTransition] = useTransition();

  /**
   * One correction attempt: the patch, what it makes the record, and the
   * candidates the clerk has seen and judged to be other people.
   *
   * Empty on the first attempt — which is the ordinary patch body it has always
   * been, and the only body a municipality without the capability ever sends
   * (`duplicateConfirmation` defaults it).
   */
  const save = (
    patch: UpdateResidentInput,
    entered: DuplicateSubjectDetails,
    acknowledged: readonly string[],
  ) => {
    // Here rather than only at the call site that parses, so the dialog's
    // *proceed* clears a previous refusal too: a message under an input the
    // clerk has not touched since is a message about a request that is no
    // longer being made (§85).
    setErrors({});
    setRefusal(null);

    startTransition(async () => {
      const result = await apiFetch<ResidentUpdatePayload>(
        `/api/residents/${resident.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          // §39's details and §45's confirmation in one body, parsed by the
          // route through two schemas that own disjoint keys — neither can be
          // used to smuggle the other's fields (`duplicateConfirmation`).
          body: JSON.stringify({
            ...(patch satisfies UpdateResidentInput),
            acknowledgedDuplicates: acknowledged,
          }),
        },
      );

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
        // submissions was never acknowledged and is a warning in its own right.
        setWarning({ patch, entered, candidates: result.data.candidates });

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

    save(parsed.data, enteredDetails(values), []);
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
      {/*
        Outside the `<form>`, so the dialog's own buttons cannot submit it, and
        rendered from the warning rather than in place of the inputs — which is
        what makes *Cancel* free: the fields are still mounted behind it,
        holding every correction that was typed.
      */}
      {warning === null ? null : (
        <DuplicateDialog
          entered={warning.entered}
          candidates={warning.candidates}
          pending={pending}
          pendingLabel="Saving…"
          onProceed={() =>
            save(
              warning.patch,
              warning.entered,
              warning.candidates.map((candidate) => candidate.resident.id),
            )
          }
          onCancel={() => setWarning(null)}
        />
      )}
    </Card>
  );
}

/**
 * §43's "what you entered", read off the whole form rather than off the patch.
 *
 * The five identity fields the dialog prints, trimmed as the contract trims
 * them: the registration form hands the dialog its *parsed* input, so a clerk
 * who typed a trailing space would otherwise see it on one form and not on the
 * other — and the space is not part of what was matched either way
 * (`optionalDetail`). An empty string survives as an empty string, which
 * `residentFullName` drops rather than rendering as a double space.
 */
function enteredDetails(values: ResidentFormValues): DuplicateSubjectDetails {
  return {
    firstName: values.firstName.trim(),
    middleName: values.middleName.trim(),
    lastName: values.lastName.trim(),
    suffix: values.suffix.trim(),
    dateOfBirth: values.dateOfBirth.trim(),
  };
}
