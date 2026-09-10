"use client";

import { TriangleAlertIcon } from "lucide-react";

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * Why this member arrived with no access despite having been invited into a
 * barangay (PRD §47, §56.1; #66, ADR-0017).
 *
 * The one case: an administrator chose a barangay at invite time, it was
 * deactivated before the invitation was accepted, and the webhook refused to
 * apply a barangay nothing else in the system would accept either. The member
 * is unassigned, which is correct — what is not obvious from the row is *why*,
 * and from the administrator's side it otherwise reads as "I gave her a
 * barangay and she still cannot see anything".
 *
 * An icon and a tooltip, and deliberately nothing more: no banner, no
 * notification, no email. The fact belongs beside the state it explains, on the
 * row of the person it is about, and the fix — assign a barangay — is the button
 * already in that row.
 *
 * `"use client"` because a tooltip is a hover, which is the only reason this is
 * not part of the server-rendered table beside it. Its own `TooltipProvider`
 * rather than one in the layout: a handful of rows in one municipality carry
 * this, so a provider around the whole application would exist for the rows that
 * do not.
 *
 * The text is in the icon's `aria-label` as well as the tooltip, because a
 * tooltip is not reachable without a pointer and the explanation is the whole
 * point of the control.
 */
export function DroppedScopeWarning({ barangayName }: { barangayName: string }) {
  /**
   * "Barangay" before the name, because that is how the unit is named in
   * speech and in §56's own copy: the rows hold "San Roque" and "Poblacion",
   * and a sentence beginning "San Roque was deactivated" reads like a
   * municipality (§91).
   */
  const explanation =
    `Arrived without a scope: Barangay ${barangayName} was deactivated after ` +
    `the invitation was sent. Assign a barangay.`;

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            // Focusable, so the explanation is reachable from the keyboard as
            // well as from a hover.
            tabIndex={0}
            role="img"
            aria-label={explanation}
            className="text-destructive"
          >
            <TriangleAlertIcon aria-hidden className="size-4" />
          </span>
        </TooltipTrigger>
        <TooltipContent>{explanation}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
