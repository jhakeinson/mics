"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { BarangayPayload } from "@/app/api/barangays/payload";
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
  BARANGAY_FIELDS,
  updateBarangayInput,
} from "@/modules/barangays/contract";

import {
  BarangayFieldInputs,
  fieldMessages,
  reportWriteFailure,
  type BarangayFieldErrors,
  type BarangayFormValues,
} from "./barangay-fields";

/**
 * Correcting a barangay's details and contact information, without needing
 * support (PRD §55).
 *
 * It sends the fields the administrator actually changed, not the whole form:
 * the audit trail stores a diff (§46), and a patch is the shape that says which
 * fields those were. The server re-derives the same thing from the row it is
 * updating, so a client that sent everything would still be audited correctly —
 * this is the honest request, not the enforcement (CODING_STANDARDS 1.6).
 *
 * A deactivated barangay is editable here too. Correcting the spelling of a unit
 * that was merged away is exactly the tidying an administrator does afterwards,
 * and the deactivation is about new records rather than about the row being
 * frozen (§47).
 */

function formValues(barangay: BarangayPayload): BarangayFormValues {
  return {
    name: barangay.name,
    // Three nullable columns, and an input's value is a string either way.
    psgcCode: barangay.psgcCode ?? "",
    address: barangay.address ?? "",
    contactInformation: barangay.contactInformation ?? "",
  };
}

function changedFields(
  barangay: BarangayPayload,
  values: BarangayFormValues,
): Partial<BarangayFormValues> {
  const original = formValues(barangay);

  return Object.fromEntries(
    BARANGAY_FIELDS.filter(
      (field) => values[field].trim() !== original[field].trim(),
    ).map((field) => [field, values[field]]),
  );
}

export function EditBarangayDialog({
  barangay,
  onEdited,
}: {
  barangay: BarangayPayload;
  onEdited: (barangay: BarangayPayload) => void;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<BarangayFormValues>(() =>
    formValues(barangay),
  );
  const [errors, setErrors] = useState<BarangayFieldErrors>({});
  const [pending, startTransition] = useTransition();

  /**
   * Reopening starts from the row as it now is, so a cancelled edit is not
   * still sitting in the inputs the next time the dialog is opened.
   */
  const toggle = (next: boolean) => {
    if (next) {
      setValues(formValues(barangay));
      setErrors({});
    }

    setOpen(next);
  };

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const patch = changedFields(barangay, values);

    if (Object.keys(patch).length === 0) {
      toast.info("Nothing to save.", { description: "No detail was changed." });
      setOpen(false);

      return;
    }

    const parsed = updateBarangayInput.safeParse(patch);

    if (!parsed.success) {
      setErrors(fieldMessages(parsed.error));

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<BarangayPayload>(
        `/api/barangays/${barangay.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parsed.data),
        },
      );

      if (!result.ok) {
        // The dialog stays open either way, so a field-level refusal is
        // corrected where its message is (§85).
        reportWriteFailure(result.error, setErrors);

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
          <DialogTitle>Edit {barangay.name}</DialogTitle>
          <DialogDescription>
            The records already attributed to it are unaffected.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-6">
          <BarangayFieldInputs
            idPrefix={`edit-${barangay.id}`}
            values={values}
            errors={errors}
            disabled={pending}
            onChange={(field, value) =>
              setValues((current) => ({ ...current, [field]: value }))
            }
          />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => toggle(false)}
            >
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
