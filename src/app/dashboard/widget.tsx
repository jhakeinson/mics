import { Suspense, type ReactNode } from "react";

import { AppError } from "@/lib/errors/app-error";

import { WidgetErrorBoundary } from "./widget-boundary";
import { WidgetFrame, WidgetSkeleton } from "./widget-frame";

/**
 * **A widget, as a shape rather than as a figure** (PRD §48, §77, §85;
 * ticket 116).
 *
 * One endpoint, one aggregate, one card — with its own suspense boundary and
 * its own error boundary, so it loads independently of every other widget on
 * the page. That is §77's "dashboards should support reusable widgets" made
 * structural, and the seam the rest of Phase 9 composes: eight more figures
 * land inside this same slot without editing it.
 *
 * **Independence is the acceptance criterion and this is where it is bought.**
 * A slow figure delays its own card and nothing else, because the `Suspense`
 * boundary is *inside* the page rather than around it — the header, the grid
 * and every sibling widget have already been flushed to the browser by the time
 * a count returns. A failing figure replaces its own card's contents, because
 * the error boundary is inside too.
 *
 * **The card is this file's and the figure is the child's.** The heading and
 * the sentence under it are rendered once, outside both boundaries, so the
 * loading, resolved and failed states cannot disagree about what the card is
 * called — and a widget component has no title of its own to keep in step.
 *
 * **A widget does not know which dashboard it is on.** Nothing here names a
 * municipality, a barangay or a scope: the aggregate behind the figure is
 * computed under the caller's own scope in SQL
 * (`src/modules/dashboard/repository.ts`), so the same widget renders a
 * barangay clerk's figure and a municipal employee's without being told which
 * it is. A widget that had to be told would be the seam in the wrong place.
 */
export function DashboardWidget({
  title,
  description,
  className,
  failing = false,
  fallback = <WidgetSkeleton />,
  children,
}: {
  readonly title: string;
  readonly description: string;
  /**
   * How much of the page's grid this card takes, passed through to the frame.
   * The *page* decides it, because the grid is the page's: a widget that chose
   * its own span would be one that knew what it was rendered beside (ticket 118).
   */
  readonly className?: string;
  /**
   * Makes this slot throw instead of rendering its figure — §48's counterpart
   * to `/diagnostics?fail=render`, and the same deliberate exception to
   * CODING_STANDARDS 2.1 (`DashboardPage` decides it from the address, and
   * only an exact widget key sets it).
   *
   * A property of the *slot* rather than of the widget, so a widget component
   * carries no probe code at all and eight more of them add none: the throw
   * happens here, inside this slot's own boundary, which is the arrangement
   * under test. It writes nothing, reads nothing and discloses nothing.
   */
  readonly failing?: boolean;
  /**
   * What the card holds while the figure is still being counted.
   *
   * A property of the slot, with the single-figure skeleton as its default, so
   * a widget whose aggregate is not one number can be the height it will settle
   * at — three skeleton rows for a breakdown of three figures (ticket 117). The
   * fallback belongs here rather than inside the widget component for the
   * reason the card does: it is what the *slot* shows before its child has
   * rendered at all.
   */
  readonly fallback?: ReactNode;
  /** The async server component that resolves this widget's figure. */
  readonly children: ReactNode;
}) {
  return (
    <WidgetFrame title={title} description={description} className={className}>
      {/*
        The error boundary is outside the suspense boundary on purpose: a throw
        while the fallback is showing has to be caught too, and a boundary
        *inside* `Suspense` would be unmounted along with whatever threw.
      */}
      <WidgetErrorBoundary>
        <Suspense fallback={fallback}>
          {failing ? <FailingWidget /> : children}
        </Suspense>
      </WidgetErrorBoundary>
    </WidgetFrame>
  );
}

/**
 * The probe's throw, uncaught on purpose so it reaches the boundary above —
 * which is the thing `tests/e2e/dashboard.spec.ts` is checking, and the one
 * claim no test outside a browser can make.
 */
function FailingWidget(): never {
  throw new AppError("INTERNAL_ERROR", {
    detail: "dashboard widget probe: this throw is the point",
    logFields: { probe: "dashboard-widget" },
  });
}
