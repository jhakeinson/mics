"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";

/**
 * The one control both administration screens are made of: a capability is on
 * or off, and turning it the other way is one click (PRD §36).
 *
 * One component and not one per screen, because the four places that needed it
 * — the platform-wide default, one municipality's override, and a
 * municipality's own adoption — had already begun to disagree about when the
 * button is disabled. The request's own pending state belongs to the button
 * that issued it, so a caller no longer keeps a "which row is writing"
 * key beside its data.
 *
 * `disabled` is for the caller's *other* reason to stop taking clicks — a
 * server re-render in flight after a landed write — and is deliberately
 * separate from the pending state below.
 *
 * Rendering nothing is not one of its jobs. A caller who may not write does
 * not render this at all, so there is no disabled-but-visible state to mistake
 * for "you may, just not now" (§63).
 */
export function FlagToggle({
  enabled,
  disabled = false,
  onToggle,
}: {
  /** The capability's current answer, which the click inverts. */
  enabled: boolean;
  disabled?: boolean;
  /** The write. Resolves when it has landed or been refused. */
  onToggle: (next: boolean) => Promise<void>;
}) {
  const [writing, setWriting] = useState(false);

  const click = async () => {
    setWriting(true);

    try {
      await onToggle(!enabled);
    } finally {
      // In a `finally`, so a rejected write leaves a usable button rather than
      // one stuck on "Saving…" with nothing to explain it.
      setWriting(false);
    }
  };

  return (
    <Button
      size="sm"
      // Withdrawing a capability reads as the consequential direction, because
      // it is: §36's immediate turn-off is what a misbehaving feature gets.
      variant={enabled ? "destructive" : "outline"}
      disabled={writing || disabled}
      onClick={() => void click()}
    >
      {writing ? "Saving…" : enabled ? "Turn off" : "Turn on"}
    </Button>
  );
}
