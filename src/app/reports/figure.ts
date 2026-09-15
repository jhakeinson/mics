/**
 * The grouping every §53 report's figures are printed with (ticket 129).
 *
 * A report's claim is that its figures *equal* the dashboard's, and a reader
 * checking that reads the two side by side — so `10,000` on one screen and
 * `10000` on the other is the claim looking false at §82's scale over nothing
 * but a separator (`src/app/dashboard/widget-frame.tsx` is the other side).
 *
 * Built once at module scope rather than per cell, which is where the cost of
 * `Intl` actually is — and in a file of its own rather than beside a table or a
 * column header, because both of this surface's tables print figures and
 * neither owns the formatting the other uses.
 */
export const REPORT_FIGURE = new Intl.NumberFormat();
