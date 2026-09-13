"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

/**
 * **The boundary that keeps one broken figure from taking the page down**
 * (PRD §48, §77, §85; ticket 116).
 *
 * §48's dashboard is nine figures by the end of Phase 9, each reading its own
 * endpoint. Without a boundary per widget, the first one to throw unwinds the
 * whole render into `src/app/error.tsx` and a mayor is shown a failure page
 * instead of the eight figures that were fine. So each widget gets its own, and
 * a throw is contained to the card it came from.
 *
 * A class component, and a `"use client"` one, because React offers no other
 * way: `componentDidCatch` has no hook equivalent, and an error boundary is a
 * client-side construct even when what threw was a server component. That is
 * what makes this work across the seam — a throw during the streamed render of
 * an async server component surfaces at the nearest client boundary above it,
 * which is this one, while the rest of the page has already been flushed.
 *
 * **It replaces the card's contents and not the card.** `WidgetFrame` is
 * rendered outside this by `./widget.tsx`, so the heading and the sentence
 * under it are still the ones the page declared and there is no second copy of
 * them here to drift from the original.
 *
 * **It is not an alternative to the widget handling its own refusals.** An
 * endpoint that answers 403, 404 or 500 is an `ApiResult` the widget renders as
 * an error *state* (`./total-residents.tsx`); this catches what is left — a
 * throw nothing expected. Both show a failure in place, and the distinction
 * matters to the reader only in what the message says.
 *
 * **It discloses nothing.** The message is the same sentence whatever threw,
 * and the only detail shown is React's own `digest` — a hash naming the server
 * log line (§85, §86). An error's `message` is not rendered: on the server it
 * is whatever the throw carried, which is exactly the kind of internal detail
 * CODING_STANDARDS 7.2 keeps off a screen. (`next dev` puts it on screen
 * anyway, in its own overlay; that is the dev server's doing and not this
 * component's, and `tests/e2e/dashboard.spec.ts` scopes its assertion to this
 * card for that reason.)
 */

type WidgetErrorBoundaryState = {
  /** React's own hash of the server-side error, when it minted one. */
  readonly digest: string | null;
  readonly failed: boolean;
};

export class WidgetErrorBoundary extends Component<
  { readonly children: ReactNode },
  WidgetErrorBoundaryState
> {
  state: WidgetErrorBoundaryState = { digest: null, failed: false };

  static getDerivedStateFromError(error: unknown): WidgetErrorBoundaryState {
    const digest =
      typeof error === "object" && error !== null && "digest" in error
        ? String((error as { digest: unknown }).digest)
        : null;

    return { digest, failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // The browser console, and deliberately nothing else. What threw on the
    // server is already in the server log under this digest (§86); a second
    // report from the browser would be an unauthenticated write path that
    // exists only to duplicate it.
    console.error("A dashboard widget failed to render", error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.failed) {
      return this.props.children;
    }

    return (
      <Alert variant="destructive">
        <AlertTitle>This figure could not be loaded</AlertTitle>
        <AlertDescription>
          The rest of the page is unaffected. Reload to try again
          {this.state.digest === null ? null : (
            <>
              , or quote <span className="font-mono">{this.state.digest}</span> to your
              system administrator
            </>
          )}
          .
        </AlertDescription>
      </Alert>
    );
  }
}
