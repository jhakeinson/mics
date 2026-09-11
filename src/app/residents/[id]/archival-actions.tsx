"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type { ResidentPayload } from "@/app/api/residents/payload";
import { reportApiFailure } from "@/components/failure/report-api-failure";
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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api/fetch";
import {
  archiveResidentInput,
  MAX_DELETION_REASON_LENGTH,
} from "@/modules/residents/contract";

/**
 * §47's two actions, on the record they act on (PRD §47, §63, §85; #97).
 *
 * One component for both because they are one decision with two directions and
 * the record's own state picks which is offered: a record in circulation can be
 * archived, an archived one can be restored, and neither is ever both. Two
 * components would be two places the pairing could come apart — a page showing
 * an archive form beside a restore button.
 *
 * **Whether either is offered at all is a prop, not a check made here.** The
 * decision belongs to `../access.ts`, which takes it from the route's own
 * authorizer, so this cannot offer a control the route would refuse
 * (CODING_STANDARDS 1.3). Absent rather than disabled when the caller does not
 * hold the permission: a greyed-out button says a capability is being withheld,
 * and for a barangay employee nothing is being withheld — §47's soft delete is
 * the administrator's (§21.3). And none of it is enforcement: the route
 * refuses the same caller on its own checks (§63, CODING_STANDARDS 1.6).
 *
 * The reason is parsed against `archiveResidentInput` — the schema the route
 * parses — before anything leaves the browser, so a blank one is answered
 * against the textarea it belongs to rather than after a round trip (§85,
 * CODING_STANDARDS 2.4). A second copy of the message here is exactly how a
 * form and the handler behind it come to disagree about why a write was
 * refused, so the wording is the contract's.
 *
 * A `CONFLICT` from either route — the record was archived or restored by
 * somebody else between this page rendering and the click — has no input to
 * blame, so it reaches §85's toast through `reportApiFailure` and the refresh
 * below brings the page to the state it is actually in.
 *
 * No colour literals and no palette classes: `destructive` is a token-backed
 * variant, so a municipality's branding reaches this card like any other
 * (CODING_STANDARDS 6.2, 6.3, §17.2).
 */
export function ResidentArchivalActions({
  resident,
  mayArchive,
  mayRestore,
}: {
  resident: ResidentPayload;
  mayArchive: boolean;
  mayRestore: boolean;
}) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  /**
   * Both writes land here, and both end in a refresh of the server component
   * that rendered this: the record's page is where the outcome is legible —
   * the banner appearing or going — and the write has just invalidated the
   * cached read behind it (ADR-0004). There is nowhere to navigate to, because
   * the record is already the page somebody is on.
   *
   * One function for the pair, so the two directions cannot come to report a
   * failure differently. A refusal from either has no input to blame — a
   * `CONFLICT` means somebody else moved the record between this page
   * rendering and the click — so it reaches §85's toast rather than the
   * textarea, and the refresh brings the page to the state it is actually in.
   */
  const post = (action: "archive" | "restore", body?: unknown) =>
    startTransition(async () => {
      const result = await apiFetch<ResidentPayload>(
        `/api/residents/${resident.id}/${action}`,
        body === undefined
          ? { method: "POST" }
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      );

      if (!result.ok) {
        reportApiFailure(result.error);

        return;
      }

      setReason("");
      setError(null);
      router.refresh();
    });

  const archive = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = archiveResidentInput.safeParse({ reason });

    if (!parsed.success) {
      // The contract's own wording rather than a copy: there is one rule and
      // one message, and a form that restated it is how a form and the handler
      // behind it come to disagree about why a write was refused.
      setError(parsed.error.issues[0]?.message ?? null);

      return;
    }

    setError(null);
    post("archive", parsed.data);
  };

  if (resident.archived !== null) {
    if (!mayRestore) {
      return null;
    }

    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Restore this record</CardTitle>
          <CardDescription>
            The record returns to the register as an active resident, and the
            reason it was archived for is cleared. Who restored it and when is
            recorded.
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button
            type="button"
            disabled={pending}
            onClick={() => post("restore")}
          >
            {pending ? "Restoring…" : "Restore record"}
          </Button>
        </CardFooter>
      </Card>
    );
  }

  if (!mayArchive) {
    return null;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Archive this record</CardTitle>
        <CardDescription>
          {/*
            What archiving does and does not do, said plainly, because the
            control a person is most likely to hesitate over is the one whose
            consequences they cannot see. Nothing is deleted (§47,
            CODING_STANDARDS 4.5) and the record can be restored, which is the
            fact that makes the action safe to offer at all.
          */}
          The resident drops out of lists, searches and reports. Nothing is
          deleted: the record keeps its resident code and can be restored.
        </CardDescription>
      </CardHeader>
      <form onSubmit={archive}>
        <CardContent className="flex flex-col gap-2">
          <Label htmlFor="deletion-reason">Reason for archiving</Label>
          <Textarea
            id="deletion-reason"
            name="reason"
            value={reason}
            disabled={pending}
            maxLength={MAX_DELETION_REASON_LENGTH}
            aria-invalid={error !== null}
            aria-describedby={error === null ? undefined : "deletion-reason-error"}
            placeholder="Moved out of the barangay; recorded in error; deceased."
            onChange={(event) => setReason(event.target.value)}
          />
          {error === null ? null : (
            <FieldError id="deletion-reason-error">{error}</FieldError>
          )}
          <p className="text-xs text-muted-foreground">
            {/*
              Required, and said before the refusal rather than only after it:
              the reason is the whole value of a soft delete, and a record
              archived with a blank one is a row nobody can later explain (§47).
            */}
            Required. This is what somebody reading the record later will be
            told.
          </p>
        </CardContent>
        <CardFooter className="mt-8">
          <Button type="submit" variant="destructive" disabled={pending}>
            {pending ? "Archiving…" : "Archive record"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}
