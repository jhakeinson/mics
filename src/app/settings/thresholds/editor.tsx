"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import type {
  ClassificationThresholdsPayload,
  ThresholdPayload,
} from "@/app/api/settings/thresholds/payload";
import { reportWriteFailure } from "@/components/failure/field-errors";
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
  isThresholdField,
  THRESHOLD_FIELDS,
  thresholdFormValues,
  thresholdSubmission,
  type ThresholdField,
  type ThresholdFormErrors,
  type ThresholdFormValues,
} from "./form";

/**
 * §40's thresholds editor (PRD §40, §21.3; #76, story 8).
 *
 * A form over `/api/settings/thresholds` rather than a Server Action, like
 * every other mutation (ADR-0001) — which is why submit and pending state are
 * the component's own: there is no `useActionState` to get them from.
 *
 * Nothing here decides what a valid threshold is. `thresholdSubmission` parses
 * the shared contract, so the message shown against an input is the message
 * the route would have answered with; the route parses it again on arrival,
 * because the server enforces independently of the UI (CODING_STANDARDS 1.6,
 * §63). `readOnly` hides the save button from a caller who may read the
 * numbers and not move them — that is the UX half, and the `PUT` handler
 * refuses them whatever this renders.
 */

type FieldCopy = {
  readonly label: string;
  readonly description: string;
};

const COPY: Readonly<Record<ThresholdField, FieldCopy>> = {
  minorMaxAge: {
    label: "Oldest age still a minor",
    description:
      "A resident of this age or younger is a minor. The default is 17, so an 18-year-old is an adult.",
  },
  seniorMinAge: {
    label: "Youngest age already a senior citizen",
    description:
      "A resident of this age or older is a senior citizen. The default is 60, so a 59-year-old is an adult.",
  },
};

/**
 * Where a value came from, said in words a person reads (§29's shape, applied
 * to settings).
 *
 * The three layers collapse to two sentences on purpose: whether an inherited
 * value came from the platform's own row or from the deployment's environment
 * is an operations detail, and both mean the same thing to an administrator —
 * *your municipality has not chosen this*.
 */
function provenance(threshold: ThresholdPayload): string {
  return threshold.source === "MUNICIPALITY"
    ? "Set by your municipality."
    : "Inherited. Saving will make it your municipality's own.";
}

export function ThresholdsEditor({
  initial,
  readOnly,
}: {
  initial: ClassificationThresholdsPayload;
  readOnly: boolean;
}) {
  const [thresholds, setThresholds] = useState(initial);
  const [values, setValues] = useState<ThresholdFormValues>(() => thresholdFormValues(initial));
  const [errors, setErrors] = useState<ThresholdFormErrors>({});
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const submission = thresholdSubmission(values);

    if (!submission.ok) {
      // The administrator's other edit stays exactly as typed: `values` is
      // untouched, so a refused pair costs them neither number.
      setErrors(submission.errors);

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<ClassificationThresholdsPayload>(
        "/api/settings/thresholds",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(submission.input),
        },
      );

      if (!result.ok) {
        // On the input the route blamed, or in §85's toast when it blamed none
        // (ADR-0015). The overlap refusal comes back as a `fieldErrors` entry,
        // so a pair this browser's parse somehow let through still lands
        // beside the number that has to move rather than in a banner.
        reportWriteFailure(result.error, isThresholdField, setErrors);

        return;
      }

      // What was saved, as the rows came back — so the provenance beside each
      // input now says the municipality's own.
      setThresholds(result.data);
      setValues(thresholdFormValues(result.data));
      toast.success("Classification thresholds saved.");
      // Every resident's age group is derived from these two numbers on the
      // way out (ADR-0020), so a page already rendered against the old pair is
      // now showing a classification nobody would get again.
      router.refresh();
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Age classification</CardTitle>
        <CardDescription>
          Every resident&rsquo;s age group is worked out from their date of birth and these
          two ages, each time a page is opened. Nothing is stored, so a change applies to
          every record straight away.
        </CardDescription>
      </CardHeader>
      <form onSubmit={submit}>
        <CardContent>
          <FieldGroup>
            {THRESHOLD_FIELDS.map((field) => {
              const copy = COPY[field];
              const id = `threshold-${field}`;
              const invalid = errors[field] !== undefined;

              return (
                <Field key={field} data-invalid={invalid}>
                  <FieldLabel htmlFor={id}>{copy.label}</FieldLabel>
                  <Input
                    id={id}
                    name={field}
                    type="number"
                    inputMode="numeric"
                    value={values[field]}
                    aria-invalid={invalid}
                    disabled={pending || readOnly}
                    readOnly={readOnly}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field]: event.target.value }))
                    }
                  />
                  <FieldDescription>
                    {copy.description} {provenance(thresholds[field])}
                  </FieldDescription>
                  <FieldError>{errors[field]}</FieldError>
                </Field>
              );
            })}
          </FieldGroup>
        </CardContent>
        {readOnly ? null : (
          <CardFooter className="mt-6">
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : "Save thresholds"}
            </Button>
          </CardFooter>
        )}
      </form>
    </Card>
  );
}
