import {
  REPORT_SORT_DIRECTIONS,
  type ReportQuery,
  type ReportSort,
  type ReportSortDirection,
} from "@/modules/reports/query-contract";
// The narrow window file and not the module barrel, which re-exports the report
// readers and the database with them (CODING_STANDARDS 6.6).
import type { ReportWindowQuery } from "@/modules/reports/window";

/**
 * A report's state, as a query string (PRD §50.1, §53;
 * CODING_STANDARDS 6.5; #127).
 *
 * The ordering lives in the URL and nowhere else, which is what makes a report
 * shareable: the rows are the server's answer to the address, so a sorted
 * report can be linked, reloaded and bookmarked, and all three come back as
 * the same report.
 *
 * Pure, and importing only the contract, so the server-rendered column headers
 * here and any `"use client"` control a later report adds build the same
 * address (CODING_STANDARDS 6.6, 8.1).
 *
 * **A sibling of `src/app/residents/query.ts` rather than a generic shared
 * with it**, and the reason is the same one that file gives for not sharing
 * with §56's staff list: the two are converging on nothing. The registry's
 * address carries §51's term, §52's nine filters and a page window; a report's
 * carries an ordering and, once #130 lands, a date range. Unifying them would
 * buy one deduplication now and pay for it in a shared abstraction with a flag
 * for each screen.
 *
 * **The shape #129 to #133 copy.** A report's parameters are written out here
 * from the parsed query, and the controls that change them do it by replacing
 * a field rather than by assembling a URL of their own.
 */

/**
 * One parsed query as a query string, exactly as it stands.
 *
 * Every field of the contract travels, at its default as well — a report's
 * ordering is written out rather than omitted when unchanged, so a column
 * header's `href` is this function over a query with one field replaced, and
 * "sorted by name" and "sorted by name, flipped" are two addresses built the
 * same way.
 */
export function reportParams(query: ReportQuery): string {
  const params = new URLSearchParams();

  params.set("sort", query.sort);
  params.set("direction", query.direction);

  return `?${params.toString()}`;
}

/**
 * The address one of a report's controls asks for: the parsed query with some
 * of it replaced.
 *
 * An override of `undefined` would clear the field, as it does on the
 * registry's own builder — `Partial` is what allows a key to be omitted
 * instead, and an omitted key is what "leave it alone" is spelled as. The
 * parse is total, so a cleared field comes back as its default rather than as
 * an error.
 *
 * There is no window to reset here, which is the one line
 * `residentListAddress` has that this does not. #130's date range is a
 * parameter of the same kind as these and needs no special handling either; a
 * report that grows a page window would need this function to reset it, for
 * the reason that one gives.
 */
export function reportAddress(
  query: ReportQuery,
  overrides: Partial<ReportQuery>,
): string {
  return reportParams({ ...query, ...overrides });
}

const [ASCENDING, DESCENDING] = REPORT_SORT_DIRECTIONS;

/**
 * The direction clicking a column header asks for.
 *
 * A column that is not the current sort starts in the direction that column is
 * *read* in rather than always ascending, which is where this departs from the
 * registry's `nextDirection` — and it is a report's difference rather than an
 * inconsistency. A name is read A to Z; a figure is read largest first, which
 * is what the question "which barangay has the most" means and what §48's own
 * widget answers in. Clicking *Residents* and getting the smallest barangays
 * would be a first click nobody wants.
 *
 * The current column flips, because that is what clicking it again means.
 */
export function nextReportDirection(
  query: ReportQuery,
  column: ReportSort,
): ReportSortDirection {
  if (query.sort !== column) {
    return column === "name" ? ASCENDING : DESCENDING;
  }

  return query.direction === ASCENDING ? DESCENDING : ASCENDING;
}

/**
 * A windowed report's state, as a query string (#130).
 *
 * `reportParams` above with the two window fields appended when they are
 * present — and **omitted when they are not**, which is the one place this
 * builder departs from that one's "every field travels" rule and is a
 * departure with a reason. The ordering has a default that means something
 * ("largest first") and writing it out keeps a column header's `href` a
 * one-field replacement. The window's absence *is* a value: it means "§48's
 * thirty days, ending today", which is a window that moves with the calendar.
 * Writing today's resolved dates into the address instead would freeze it —
 * a colleague opening the link next month would read a stale month under a
 * report that claims to be recent, which is the shared-link failure
 * `recentActivityWindow` names.
 *
 * So an address with no window is the live default, and an address with one is
 * exactly the period the reader asked for. Both come back as the report they
 * describe.
 */
export function reportWindowParams(query: ReportWindowQuery): string {
  const params = new URLSearchParams(reportParams(query).slice(1));

  if (query.from !== undefined && query.to !== undefined) {
    params.set("from", query.from);
    params.set("to", query.to);
  }

  return `?${params.toString()}`;
}

/**
 * The address one of a windowed report's controls asks for.
 *
 * `reportAddress`'s `Partial` override for the same reason, and the same
 * caveat: an explicit `undefined` clears a field and an omitted key leaves it
 * alone. Clearing *both* window fields is how a control offers "back to the
 * last 30 days" — the parse accepts neither end and `resolveReportWindow`
 * answers §48's window, so there is no "reset" value to spell.
 */
export function reportWindowAddress(
  query: ReportWindowQuery,
  overrides: Partial<ReportWindowQuery>,
): string {
  return reportWindowParams({ ...query, ...overrides });
}
