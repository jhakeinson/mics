"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { BarangayPayload } from "@/app/api/barangays/payload";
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

/**
 * Stopping — or resuming — a barangay's acceptance of new records (PRD §55,
 * §47).
 *
 * Confirmed in a dialog rather than on the click, because it changes where the
 * municipality's staff may file records and that is not obvious from a toggle.
 * The copy says what deactivating actually does: nothing is deleted, the
 * history stays, and the unit stops taking new records — so the administrator
 * is agreeing to the real consequence, and can see that it is reversible.
 *
 * One dialog for both directions, matching the one route behind it: a
 * reactivation an administrator cannot find is a deactivation they cannot undo.
 */

/** The copy for each direction, so neither describes the other's consequence. */
const COPY = {
  ACTIVE: {
    action: "Reactivate",
    pending: "Reactivating…",
    title: (name: string) => `Reactivate ${name}?`,
    description:
      "It starts accepting new records again. Nothing about its existing records changes.",
    confirmed: (name: string) => `${name} accepts new records again.`,
    variant: "default",
  },
  INACTIVE: {
    action: "Deactivate",
    pending: "Deactivating…",
    title: (name: string) => `Deactivate ${name}?`,
    description:
      "Nothing is deleted — every record attributed to it is retained, and its history stays readable. It stops accepting new records, and you can reactivate it at any time.",
    confirmed: (name: string) => `${name} no longer accepts new records.`,
    variant: "destructive",
  },
} as const satisfies Record<
  BarangayPayload["status"],
  { readonly variant: "default" | "destructive" } & Record<string, unknown>
>;

export function BarangayActivationDialog({
  barangay,
  onChanged,
}: {
  barangay: BarangayPayload;
  onChanged: (barangay: BarangayPayload) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  /** The state this button moves the row to, which is the other one. */
  const status = barangay.status === "ACTIVE" ? "INACTIVE" : "ACTIVE";
  const copy = COPY[status];

  const submit = () =>
    startTransition(async () => {
      const result = await apiFetch<BarangayPayload>(
        `/api/barangays/${barangay.id}/status`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status }),
        },
      );

      if (!result.ok) {
        reportApiFailure(result.error);

        return;
      }

      toast.success(copy.confirmed(result.data.name));
      onChanged(result.data);
      setOpen(false);
    });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          {copy.action}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{copy.title(barangay.name)}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={copy.variant}
            disabled={pending}
            onClick={submit}
          >
            {pending ? copy.pending : copy.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
