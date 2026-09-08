"use client";

import { FailureState } from "@/components/failure/failure-state";
import { Button } from "@/components/ui/button";
import { ERROR_MESSAGES } from "@/lib/errors/codes";
import { useCorrelationReference } from "@/lib/logging/correlation-context";

/**
 * What a user sees when a render fails anywhere below the root template.
 *
 * The `error` argument is deliberately absent from the signature. Nothing on
 * it may be rendered: its message is either a stack-bearing detail (in
 * development) or Next's own placeholder, and its digest is a hash that means
 * nothing to a person (CODING_STANDARDS 7.1). The failure itself is already in
 * the log with this request's correlation id — `src/instrumentation.ts` put it
 * there — and the id below is what ties the two together.
 */
export default function RenderFailure({ retry }: { retry: () => void }) {
  const reference = useCorrelationReference();

  return (
    <FailureState
      title="We couldn't display this page."
      message={ERROR_MESSAGES.INTERNAL_ERROR}
      reference={reference}
    >
      <Button onClick={() => retry()}>Try again</Button>
    </FailureState>
  );
}
