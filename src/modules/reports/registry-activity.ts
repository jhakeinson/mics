import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import type { BarangayPopulation } from "@/modules/dashboard";

import { orderedReportRows } from "./query-contract";
import { residentActivityByBarangay } from "./repository";
import { resolveReportWindow, type ReportWindow, type ReportWindowQuery } from "./window";

/**
 * §53's two activity reports: where the register was added to, and where it
 * was corrected, over a period the reader chooses (PRD §22.1, §41, §47, §48,
 * §50.1, §53, §61, §78; #120, #127, #130).
 *
 * **What §48 fixes, this lets the reader set, and that is the one difference.**
 * Phase 9's dashboard states thirty days on the widget and argues that a
 * configurable window would be a system setting, an audit row and an
 * administration screen §48 does not ask for
 * (`@/modules/dashboard/recent-activity`). That argument is about a *setting* —
 * a stored value, owned by somebody, that changes what every reader sees. It
 * does not reach a report, where the range is a parameter of one reading,
 * travels in the address, and is stated on the answer. Nothing is stored,
 * nobody administers it, and two readers asking different questions get
 * different answers rather than one of them silently changing the other's.
 *
 * **The window a report opens on is §48's window**, so a reader arriving from
 * the dashboard is looking at the period they were just shown before they
 * change anything (`./window.ts`).
 *
 * **The rows are `residentsByBarangay`'s shape**, because the question is
 * "where" — a consolidator assigns follow-up to a barangay, not to a date. So
 * the report answers one row per barangay in scope, *including the ones at
 * zero*, which is the row that says a unit has filed nothing all quarter. The
 * residents behind a figure are the registry's own list, reached by the link
 * the report writes over §52's date filters
 * (`src/app/reports/registry-activity-table.tsx`) — this module does not grow
 * a second listing of residents.
 *
 * **The shape is `./residents-by-barangay.ts`'s**, deliberately: a function
 * taking the resolved scope, the pooled database and the parsed query, reading
 * an aggregate and ordering the answer. It opens no transaction, holds no
 * permission check and knows nothing about the flag.
 */

/** The rows, and the window they were actually taken over. */
export type RegistryActivityReport = {
  readonly entries: readonly BarangayPopulation[];
  /**
   * Answered rather than assumed, because the address may have carried no
   * window at all and the reader still has to be told which period the figures
   * describe. §48's widget states its thirty days for the same reason: a
   * figure whose period is only in the URL loses it the moment somebody copies
   * the number off the screen.
   */
  readonly window: ReportWindow;
};

/** §53's "recently registered residents", over the chosen window. */
export async function recentlyRegisteredReport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ReportWindowQuery,
): Promise<RegistryActivityReport> {
  return activityReport(context, db, query, "REGISTERED");
}

/**
 * §53's "recently modified residents", over the chosen window.
 *
 * Its figures include the registrations, because `updated_at` moves on the
 * insert too — the same reading §48's pair of figures has, and the report says
 * so on screen rather than leaving a reader to discover that the two columns
 * overlap.
 */
export async function recentlyModifiedReport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ReportWindowQuery,
): Promise<RegistryActivityReport> {
  return activityReport(context, db, query, "MODIFIED");
}

/**
 * The two reports' one function.
 *
 * Private, and the subject is its parameter and neither public one's: which
 * timestamp a caller may ask about is settled by which report they opened,
 * exactly as `listCandidatesWithStatus` settles a status in
 * `@/modules/duplicates/repository` — a subject a request could name would
 * move that decision into a query string for no gain, since the two reports
 * are two addresses anyway.
 */
async function activityReport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ReportWindowQuery,
  subject: "REGISTERED" | "MODIFIED",
): Promise<RegistryActivityReport> {
  // Resolved once, here, and returned with the rows: the aggregate and the
  // sentence that states the period are then the same two days by
  // construction. Resolving it again in the page would be a second reading of
  // "which day is it" across a midnight the report could straddle (§78).
  const window = resolveReportWindow(query);

  return {
    entries: orderedReportRows(
      await residentActivityByBarangay(context, db, subject, window),
      query,
    ),
    window,
  };
}
