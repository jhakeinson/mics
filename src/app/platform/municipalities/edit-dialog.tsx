"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { MunicipalityPayload } from "@/app/api/municipalities/payload";
import { reportApiFailure } from "@/components/failure/report-api-failure";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api/fetch";
import {
  MUNICIPALITY_FIELDS,
  updateMunicipalityInput,
  type MunicipalityField,
} from "@/modules/municipalities/contract";

import {
  fieldMessages,
  MunicipalityFieldInputs,
  type MunicipalityFormValues,
} from "./municipality-fields";

/**
 * Correcting a municipality's details without touching the database (PRD §57).
 *
 * It sends the fields the administrator actually changed, not the whole form:
 * the audit trail stores a diff (§46), and a patch is the shape that says which
 * fields those were. The server re-derives the same thing from the row it is
 * updating, so a client that sent everything would still be audited correctly —
 * this is the honest request, not the enforcement (CODING_STANDARDS 1.6).
 */

function formValues(municipality: MunicipalityPayload): MunicipalityFormValues {
  return {
    name: municipality.name,
    province: municipality.province,
    region: municipality.region,
    // The column is nullable — a municipality can be provisioned before its
    // code is confirmed — and an input's value is a string either way.
    psgcCode: municipality.psgcCode ?? "",
  };
}

function changedFields(
  municipality: MunicipalityPayload,
  values: MunicipalityFormValues,
): Partial<MunicipalityFormValues> {
  const original = formValues(municipality);

  return Object.fromEntries(
    MUNICIPALITY_FIELDS.filter(
      (field) => values[field].trim() !== original[field].trim(),
    ).map((field) => [field, values[field]]),
  );
}

export function EditMunicipalityDialog({
  municipality,
  onEdited,
}: {
  municipality: MunicipalityPayload;
  onEdited: (municipality: MunicipalityPayload) => void;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<MunicipalityFormValues>(() =>
    formValues(municipality),
  );
  const [errors, setErrors] = useState<Partial<MunicipalityFormValues>>({});
  const [pending, startTransition] = useTransition();

  /**
   * Reopening starts from the row as it now is, so a cancelled edit is not
   * still sitting in the inputs the next time the dialog is opened.
   */
  const toggle = (next: boolean) => {
    if (next) {
      setValues(formValues(municipality));
      setErrors({});
    }

    setOpen(next);
  };

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const patch = changedFields(municipality, values);

    if (Object.keys(patch).length === 0) {
      toast.info("Nothing to save.", { description: "No detail was changed." });
      setOpen(false);

      return;
    }

    const parsed = updateMunicipalityInput.safeParse(patch);

    if (!parsed.success) {
      setErrors(fieldMessages(parsed.error));

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<MunicipalityPayload>(
        `/api/municipalities/${municipality.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parsed.data),
        },
      );

      if (!result.ok) {
        reportApiFailure(result.error);

        return;
      }

      toast.success(`${result.data.name} is up to date.`);
      onEdited(result.data);
      setOpen(false);
    });
  };

  return (
    <Dialog open={open} onOpenChange={toggle}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Edit
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit {municipality.name}</DialogTitle>
          <DialogDescription>
            Its identity, branding and hostname are unaffected.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-6">
          <MunicipalityFieldInputs
            idPrefix={`edit-${municipality.id}`}
            values={values}
            errors={errors}
            disabled={pending}
            onChange={(field: MunicipalityField, value) =>
              setValues((current) => ({ ...current, [field]: value }))
            }
          />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => toggle(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : "Save changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
