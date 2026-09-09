"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { MunicipalityPayload } from "@/app/api/municipalities/payload";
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
 * Withdrawing a municipality (PRD §57, `municipality.archive` in §21.4).
 *
 * Confirmed in a dialog rather than on the click, because it is the one action
 * on this screen a mistake is not obviously undoable from. The copy says what
 * archiving actually does — nothing is deleted, the hostname stops serving —
 * so the administrator is agreeing to the real consequence.
 */
export function ArchiveMunicipalityDialog({
  municipality,
  onArchived,
}: {
  municipality: MunicipalityPayload;
  onArchived: (municipality: MunicipalityPayload) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  const archive = () =>
    startTransition(async () => {
      const result = await apiFetch<MunicipalityPayload>(
        `/api/municipalities/${municipality.id}/archive`,
        { method: "POST" },
      );

      if (!result.ok) {
        toast.error(result.error.message, {
          description: `Reference ${result.error.correlationId}`,
        });

        return;
      }

      toast.success(`${result.data.name} is archived.`, {
        description: "Its records are retained and its hostname no longer serves it.",
      });
      onArchived(result.data);
      setOpen(false);
    });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Archive
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Archive {municipality.name}?</DialogTitle>
          <DialogDescription>
            Nothing is deleted — every record it owns is retained. Its hostname stops
            resolving, so its staff and residents can no longer reach it.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={pending} onClick={archive}>
            {pending ? "Archiving…" : "Archive municipality"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
