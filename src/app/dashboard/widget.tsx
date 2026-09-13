import { Suspense, type ReactNode } from "react";

import { WidgetErrorBoundary } from "./widget-boundary";
import { WidgetFrame, WidgetSkeleton } from "./widget-frame";

/**
 * **A widget, as a shape rather than as a figure** (PRD §66, §85; ticket 116).
 *
 * One endpoint, one aggregate, one card — with its own suspense boundary and
 * its own error state, so it loads independently of every other widget on the
 * page. That is the seam the rest of Phase 9 composes: eight more figures land
 * behind this same wrapper, and ticket 122 composes all of them at a different
 * scope.
 *
 * **Independence is the acceptance criterion and this is where it is bought.**
 * A slow figure delays its own card and nothing else, because the `Suspense`
 * boundary is *inside* the page rather than around it — the header, the grid
 * and every sibling widget have already been flushed to the browser by the time
 * a count returns. A failing figure replaces its own card, because the error
 * boundary is inside too.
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
  children,
}: {
  readonly title: string;
  readonly description: string;
  /** The async server component that resolves this widget's figure. */
  readonly children: ReactNode;
}) {
  return (
    // The boundary is outside the suspense boundary on purpose: a throw while
    // the fallback is showing has to be caught too, and a boundary *inside*
    // `Suspense` would be unmounted along with whatever threw.
    <WidgetErrorBoundary title={title} description={description}>
      <Suspense
        fallback={
          <WidgetFrame title={title} description={description}>
            <WidgetSkeleton />
          </WidgetFrame>
        }
      >
        {children}
      </Suspense>
    </WidgetErrorBoundary>
  );
}
