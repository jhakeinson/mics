"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type { DuplicateCandidatePayload } from "@/app/api/duplicates/payload";
import { reportApiFailure } from "@/components/failure/report-api-failure";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api/fetch";
import {
  duplicateDecisionInput,
  type DuplicateDecision,
} from "@/modules/duplicates/review-contract";

/**
 * §44's two judgements, on the candidate they are about (PRD §44, §63, §85;
 * #95).
 *
 * One component for both because they are one decision with two directions —
 * somebody looked at a pair and settled it — and the reviewer chooses between
 * them rather than performing one and then the other. Two components would be
 * two places the refusal, the pending state and the refresh could come apart.
 *
 * **Whether either is offered at all is a prop, not a check made here.** The
 * decision belongs to `./access.ts`, which takes it from the route's own
 * authorizer, so this cannot offer a control the route would refuse
 * (CODING_STANDARDS 1.3). The whole component is absent rather than disabled
 * for a caller who may not review: a greyed-out pair of buttons says a
 * capability is being withheld, and for §78's municipal employee nothing is
 * being withheld — reading this queue across barangays is their part of it, and
 * judging is the barangay's (§21.3). None of it is enforcement: the route
 * refuses the same caller on its own checks (§63, CODING_STANDARDS 1.6).
 *
 * The decision is parsed against `duplicateDecisionInput` — the schema the
 * route parses — before anything leaves the browser, so the two cannot come to
 * disagree about what a decision is (CODING_STANDARDS 2.4, 1.6). There is no
 * field for a person to get wrong, so a failure here is a bug rather than
 * something to put beside an input, and it is reported as §85's toast like any
 * other refusal.
 *
 * A `CONFLICT` from the route — a colleague settled the pair while this page
 * was open — has no input to blame either, so it reaches the same toast, and
 * the refresh below brings the queue to the work that is actually left.
 */
export function DuplicateDecisionActions({
  candidate,
}: {
  candidate: DuplicateCandidatePayload;
}) {
  const router = useRouter();
  const [pending, setPending] = useState<DuplicateDecision | null>(null);
  const [inFlight, startTransition] = useTransition();

  /**
   * Both judgements land here, and both end in a refresh of the server
   * component that rendered this: the queue is where the outcome is legible —
   * the card going — and the write has just invalidated the cached read behind
   * it (ADR-0004). There is nowhere to navigate to, because the backlog is
   * already the page somebody is on.
   */
  const decide = (decision: DuplicateDecision) =>
    startTransition(async () => {
      setPending(decision);

      const body = duplicateDecisionInput.safeParse({ decision });

      if (!body.success) {
        setPending(null);

        return;
      }

      const result = await apiFetch<DuplicateCandidatePayload>(
        `/api/duplicates/${candidate.id}/decision`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body.data),
        },
      );

      setPending(null);

      if (!result.ok) {
        reportApiFailure(result.error);

        // Refreshed on the refusal too, so a pair somebody else has already
        // decided leaves this reviewer's screen rather than sitting there
        // refusing every press.
        router.refresh();

        return;
      }

      router.refresh();
    });

  return (
    <div className="flex flex-wrap gap-2">
      {/*
        The confirmation first and in the emphasized variant, because it is the
        judgement the queue is ordered to surface: these pairs are here because
        §42 thinks they are one person, and the reviewer's common case is
        agreeing. Neither is `destructive` — recording a decision destroys
        nothing, and the merge that would is #96's separate act on §21.3's
        separate permission (§53).
      */}
      <Button
        type="button"
        disabled={inFlight}
        onClick={() => decide("CONFIRMED_DUPLICATE")}
      >
        {pending === "CONFIRMED_DUPLICATE" ? "Recording…" : "Confirm duplicate"}
      </Button>
      <Button
        type="button"
        variant="outline"
        disabled={inFlight}
        onClick={() => decide("NOT_DUPLICATE")}
      >
        {pending === "NOT_DUPLICATE" ? "Recording…" : "Not a duplicate"}
      </Button>
    </div>
  );
}
