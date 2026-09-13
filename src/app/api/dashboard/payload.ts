import type { RecentActivityWindow } from "@/modules/dashboard/recent-activity";

/**
 * What a §48 widget endpoint answers with (PRD §48; #116).
 *
 * **One endpoint, one aggregate, one payload.** A widget loads independently —
 * its own suspense boundary, its own error state — and that is only true while
 * its read is its own: a combined "all the figures" endpoint would make the
 * slowest metric the page's latency and the first failing one the page's error
 * (`src/app/dashboard/widget.tsx`).
 *
 * A counting widget's answer is this shape. A widget whose aggregate is not a
 * count — §48's distributions, which later tickets add — declares its own
 * beside it rather than widening this one into a bag of optional fields.
 *
 * `total` and not `value`, because it is the same word §50's list payload uses
 * for the same number: the figure and the list's total are one predicate read
 * from two places (`residentsInCirculation`), and a reader comparing the two
 * screens should find the same name on both.
 */
export type DashboardCountPayload = {
  readonly total: number;
};

/**
 * A count taken over a period, and the period it was taken over (§48; #120).
 *
 * **The window is on the payload rather than recomputed by the reader**, and
 * that is the whole of how §48's activity figures keep their promise that "the
 * number and the records behind it describe the same span". The widget writes
 * the two days it was answered with into the address it links at
 * (`src/app/dashboard/metric-links.ts`), so a figure counted at 23:59:59 and a
 * link followed a second later cannot be about two different windows — which is
 * exactly what a widget that called the clock again for its `href` would
 * produce.
 *
 * It is also what states the window *on the widget*: the days under the number
 * are the days the count was taken between, rather than a sentence about thirty
 * days that nothing holds to the query.
 *
 * The window's own type is the module's that computes it, imported rather than
 * restated: two declarations of one contract are two things to keep in step,
 * and the payload is where a drift between them would first be invisible.
 *
 * `total` keeps its meaning from `DashboardCountPayload` — the same word §50's
 * list uses for the same number — and this type extends it rather than
 * restating it, so a windowed figure is a count that says *when*.
 */
export type DashboardWindowedCountPayload = DashboardCountPayload & {
  /** The inclusive calendar days the count covers, on the registry's calendar. */
  readonly window: RecentActivityWindow;
};
