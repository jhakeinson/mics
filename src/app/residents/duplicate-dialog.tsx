"use client";

import Link from "next/link";

import type { PossibleDuplicatePayload } from "@/app/api/residents/payload";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import { duplicateMatchReasons, proceedingNotice } from "./duplicate-labels";
import { residentFullName } from "./labels";

/**
 * §43's "Possible duplicate resident" — the warning a save turns into when the
 * record already looks like somebody in the registry (PRD §42, §43, §44, §45,
 * §7's stories 3, 4, 5, 6 and 18; #93).
 *
 * **A component rather than a section of the registration form**, and since #94
 * that is not a prediction: the edit form renders this same dialog. Both
 * surfaces submit §39's details, both can be answered with candidates instead
 * of a record, and both offer the same three choices. Everything it needs is a
 * prop — the details that were entered, the candidates the server raised, the
 * word for a submission in flight, and what to do when a choice is made — so it
 * holds no state, fetches nothing, and knows nothing about which endpoint it is
 * warning about.
 *
 * **It decides no authorization and computes none.** Whether this clerk may
 * open a candidate's record, and whether proceeding past it settles the pair,
 * are two questions the server answered on the payload
 * (`PossibleDuplicatePayload`); a browser comparing barangay ids would be a
 * second and weaker copy of §21.3 and §22.1. What this file owns is the words.
 *
 * **All of the candidates, never the closest one.** §43 draws one existing
 * record because one is what its mock-up had room for; a registration that
 * matched three people and was shown one would have the clerk dismiss a
 * warning they never read. Detection already bounded the list
 * (`MAX_DUPLICATE_CANDIDATES`).
 *
 * **Nothing here can lose the form.** The dialog renders beside the inputs
 * rather than in place of them and the values are the form's own state, so
 * *Cancel* is a closed dialog and nothing else — re-typing a whole
 * registration because the system was unsure is the behaviour that teaches
 * clerks to work around the registry (§7's story 6).
 */

/**
 * The details that were entered, as §43 prints them beside the existing
 * record.
 *
 * Structural rather than either form's own type, so the registration's parsed
 * input and an edit's form values both satisfy it without a conversion (#94).
 * The optional parts are optional in both.
 *
 * The edit form fills it from the **whole** form rather than from the patch it
 * sends, which is the one thing a caller here must get right: a correction to
 * an address sends no name at all, and printing "what you entered" from the
 * patch would leave §43's comparison with a blank beside a full record. What
 * was entered is the record as the clerk has it on screen.
 *
 * There is no barangay on it, and its absence is the page's decision rather
 * than an oversight: §39 has no field for one, a barangay employee holds no
 * permission to read the municipality's roster, and `/residents/new` says so
 * at length. Every *candidate* carries its own, which is what the clerk needs
 * — the question the dialog asks is whose record the existing one is.
 */
export type DuplicateSubjectDetails = {
  readonly firstName: string;
  readonly middleName?: string | null;
  readonly lastName: string;
  readonly suffix?: string | null;
  readonly dateOfBirth: string;
};

export function DuplicateDialog({
  entered,
  candidates,
  pending,
  pendingLabel,
  onProceed,
  onCancel,
}: {
  entered: DuplicateSubjectDetails;
  /** The candidates the server raised. Empty is a closed dialog. */
  candidates: readonly PossibleDuplicatePayload[];
  /** The submission this dialog's *proceed* starts is in flight. */
  pending: boolean;
  /**
   * What the proceed button says while that submission is in flight — the one
   * word that differs between the two forms (#94).
   *
   * Required rather than defaulted to the registration's, because a default is
   * what would leave an edit telling a clerk it is "Registering…" the day
   * somebody adds a third surface. The *resting* label is §43's own and is not
   * a prop: "This Is A Different Person" is the same sentence whichever write
   * raised the warning.
   */
  pendingLabel: string;
  /** §43's "This Is A Different Person": save, acknowledging all of them. */
  onProceed: () => void;
  /** §43's "Cancel": close, and leave the form exactly as it was typed. */
  onCancel: () => void;
}) {
  const open = candidates.length > 0;

  return (
    <Dialog
      open={open}
      /*
        Radix closes on the scrim, on Escape and on the corner control, and all
        three mean *Cancel* — the one thing none of them may mean is a save.
        The form is untouched either way; there is nothing to discard.

        **Not while a proceed is in flight.** The two buttons are disabled for
        that, and these three routes out are not: dismissing the dialog with
        Escape after pressing "this is a different person" would close the
        warning over a `POST` that goes on to create the resident and navigate
        — a cancel that saved, which is the one outcome §43's third choice must
        never produce. The request cannot be recalled, so the dialog stays.
      */
      onOpenChange={(next) => {
        if (!next && !pending) {
          onCancel();
        }
      }}
    >
      <DialogContent className="max-h-[85vh] gap-6 overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          {/* §43's own words. */}
          <DialogTitle>Possible duplicate resident</DialogTitle>
          <DialogDescription>
            {/*
              What has *not* happened, first. §43 asks the system to assist
              rather than blindly reject, and a clerk who cannot tell whether
              the record was saved will either register it twice or not at all.
            */}
            Nothing has been saved yet.{" "}
            {candidates.length === 1
              ? "One record in this municipality looks like the same person."
              : `${candidates.length} records in this municipality look like the same person.`}
          </DialogDescription>
        </DialogHeader>

        <DuplicateComparison entered={entered} candidates={candidates} />

        <DialogFooter className="flex-col items-stretch gap-3 sm:flex-col sm:items-stretch">
          <p className="text-sm text-muted-foreground">
            {proceedingNotice(candidates)}
          </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <Button type="button" disabled={pending} onClick={onProceed}>
              {pending ? pendingLabel : "This is a different person"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * §43's comparison: what was entered, and every record it may already be.
 *
 * Exported and separate from the dialog above so the words a clerk reads can
 * be asserted without a browser. The unit project runs in Node with no DOM,
 * and Radix renders a dialog's content through a portal that is `null` on the
 * server — so a test of `DuplicateDialog` itself would assert an empty string
 * and pass whatever this said. The browser half, that the dialog opens at all
 * and that its three choices do what they say, is
 * `tests/e2e/duplicate-dialog.spec.ts`.
 */
export function DuplicateComparison({
  entered,
  candidates,
}: {
  entered: DuplicateSubjectDetails;
  candidates: readonly PossibleDuplicatePayload[];
}) {
  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-md border border-border bg-muted/40 p-4">
        <h3 className="text-sm font-medium text-muted-foreground">
          What you entered
        </h3>
        <p className="mt-1 text-base font-semibold">
          {residentFullName(entered)}
        </p>
        <p className="text-sm text-muted-foreground">
          Date of birth: {entered.dateOfBirth}
        </p>
      </section>

      <section className="flex flex-col gap-4">
        <h3 className="text-sm font-medium text-muted-foreground">
          {candidates.length === 1 ? "Existing record" : "Existing records"}
        </h3>
        {candidates.map((candidate) => (
          <ExistingRecord key={candidate.resident.id} candidate={candidate} />
        ))}
      </section>
    </div>
  );
}

/**
 * One candidate: who it is, where it is filed, and why the two were matched.
 *
 * The same details whichever barangay it is in, which is #92's decision
 * carried onto the screen: redacting a record the clerk cannot open would
 * leave them a warning they can neither judge nor act on. The barangay is
 * shown for exactly that reason — it is what tells them whose record it is to
 * correct — and it is the link that is withheld, not the facts.
 */
function ExistingRecord({ candidate }: { candidate: PossibleDuplicatePayload }) {
  const { resident } = candidate;
  const reasons = duplicateMatchReasons(candidate.signals);

  return (
    <article className="rounded-md border border-border p-4">
      <p className="font-mono text-sm text-muted-foreground">
        {/* §43's readable identifier — the number a clerk quotes on paper. */}
        {resident.residentCode}
      </p>
      <p className="mt-1 text-base font-semibold">
        {residentFullName(resident)}
      </p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Date of birth</dt>
        <dd>{resident.dateOfBirth}</dd>
        <dt className="text-muted-foreground">Barangay</dt>
        <dd>{resident.barangayName}</dd>
      </dl>

      {/*
        §42's "explain the reasons for a match", as sentences rather than as
        the score that produced them. The score is on the payload and is
        deliberately not here — see `./duplicate-labels.ts`.
      */}
      <h4 className="mt-3 text-sm font-medium">Why this was matched</h4>
      <ul className="mt-1 list-disc pl-5 text-sm text-muted-foreground">
        {reasons.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>

      {candidate.readable ? (
        <Link
          href={`/residents/${resident.id}`}
          className={`${buttonVariants({ variant: "outline", size: "sm" })} mt-4`}
        >
          {/* §43's own label. Often the right answer: correct the record that
              is already there rather than file a second one. */}
          View existing record
        </Link>
      ) : (
        <p className="mt-4 text-sm text-muted-foreground">
          {/*
            No link, and the reason said plainly rather than a control that
            leads to a refusal. The route refuses it independently either way
            (CODING_STANDARDS 1.6); what a disabled button would add is the
            impression that the registry is broken.
          */}
          This record is kept by Barangay {resident.barangayName}. You cannot
          open it from here — ask them to check it.
        </p>
      )}
    </article>
  );
}
