"use client";

import { FailureState } from "@/components/failure/failure-state";
import { Button } from "@/components/ui/button";
import { ERROR_MESSAGES } from "@/lib/errors/codes";

import "./globals.css";

/**
 * The boundary of last resort: the root layout or template failed, so neither
 * is there to render a document or to publish the correlation id, and this
 * file replaces them. Without them there is no id to quote, which is the one
 * difference from `error.tsx` — the failure is still in the log, and §85's
 * sentence still holds.
 *
 * The stylesheet is imported here because a replaced root layout takes its
 * imports with it, and without the tokens this would render unstyled.
 */
export default function GlobalFailure({ retry }: { retry: () => void }) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="flex min-h-full flex-col">
        <title>Something went wrong · MICS</title>
        <FailureState
          title="We couldn't load the application."
          message={ERROR_MESSAGES.INTERNAL_ERROR}
        >
          <Button onClick={() => retry()}>Try again</Button>
        </FailureState>
      </body>
    </html>
  );
}
