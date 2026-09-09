"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { DomainPayload, MunicipalityPayload } from "@/app/api/municipalities/payload";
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
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api/fetch";
import { assignPlatformSubdomainInput } from "@/modules/domains/contract";

/**
 * Giving a municipality its URL (PRD §8.2, §12, §57).
 *
 * The browser parses the same zod contract the route parses, and only that:
 * whether the hostname is a subdomain of this deployment's root domain is the
 * server's answer, because the platform's hostname configuration is not the
 * browser's to hold a copy of. Hiding this dialog from an actor who may not
 * use it would be the UX half either way — the route handler is the
 * enforcement (§63, CODING_STANDARDS 1.6).
 */
export function AssignSubdomainDialog({
  municipality,
  rootDomain,
  onAssigned,
}: {
  municipality: MunicipalityPayload;
  /** This deployment's root domain, so the field can say what a valid host looks like (§8.2). */
  rootDomain: string;
  onAssigned: (domain: DomainPayload) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hostname, setHostname] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = assignPlatformSubdomainInput.safeParse({ hostname });

    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message);

      return;
    }

    setError(undefined);

    startTransition(async () => {
      const result = await apiFetch<DomainPayload>(
        `/api/municipalities/${municipality.id}/domains`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parsed.data),
        },
      );

      if (!result.ok) {
        // The refusal as the contract words it, and the correlation id to read
        // the server's own account of it under (§85, §86). A hostname another
        // municipality holds reads as a conflict and names nobody
        // (CODING_STANDARDS 7.2).
        toast.error(result.error.message, {
          description: `Reference ${result.error.correlationId}`,
        });

        return;
      }

      toast.success(`${municipality.name} now answers on ${result.data.hostname}.`);
      onAssigned(result.data);
      setHostname("");
      setOpen(false);
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Assign subdomain
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Assign a subdomain</DialogTitle>
            <DialogDescription>
              {municipality.name} serves on it as soon as you assign it.
            </DialogDescription>
          </DialogHeader>
          <Field className="my-6" data-invalid={error !== undefined}>
            <FieldLabel htmlFor="hostname">Hostname</FieldLabel>
            <Input
              id="hostname"
              name="hostname"
              value={hostname}
              placeholder={`sanroque.${rootDomain}`}
              aria-invalid={error !== undefined}
              disabled={pending}
              onChange={(event) => setHostname(event.target.value)}
            />
            <FieldDescription>
              The whole hostname — one label under {rootDomain}, as shown. A
              municipality&apos;s own domain is verified separately.
            </FieldDescription>
            <FieldError>{error}</FieldError>
          </Field>
          <DialogFooter>
            <Button type="submit" disabled={pending}>
              {pending ? "Assigning…" : "Assign"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
