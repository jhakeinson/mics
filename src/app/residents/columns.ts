import {
  RESIDENT_SORTS,
  type ResidentSort,
} from "@/modules/residents/list-contract";

/**
 * §50's seven columns, named once (PRD §50, §50.1; #79).
 *
 * The table rendered them as seven hand-written cells until column visibility
 * arrived, and a set of columns a reader can hide has to be a *value* rather
 * than a shape in JSX: the menu offers one entry per column, the state is a
 * set of these keys, and the header and the body both ask the same set whether
 * to render. One declaration, three readers.
 *
 * Pure, and importing only the contract, so the `"use client"` menu and the
 * table can share it (CODING_STANDARDS 6.6).
 *
 * **Six of these are also `RESIDENT_SORTS`, and that overlap is deliberate
 * rather than a coincidence to be factored away.** A sort key reaches an
 * `ORDER BY` in the database and a column key reaches a `<td>` in the browser;
 * they are the same words because §50's table sorts by the columns it shows,
 * and `classification` is exactly the one that differs — a column, because §50
 * shows it, and not a sort, because ordering by §40's group is ordering by the
 * age beside it (ADR-0020). `sortableResidentColumn` below is the one place
 * the two sets are related.
 */
export const RESIDENT_COLUMNS = [
  "name",
  "dateOfBirth",
  "age",
  "sex",
  "barangay",
  "classification",
  "status",
] as const;

export type ResidentColumn = (typeof RESIDENT_COLUMNS)[number];

/**
 * The words in each heading, and in the menu that hides it.
 *
 * One record for both, so the entry in the menu and the heading it controls
 * cannot end up worded differently — which is the failure a reader cannot
 * diagnose: a checkbox whose label matches no column on screen.
 *
 * Total over the closed set, so a column added above is a compile error here
 * rather than a blank heading.
 */
export const RESIDENT_COLUMN_LABELS: Readonly<Record<ResidentColumn, string>> = {
  name: "Name",
  dateOfBirth: "Date of birth",
  age: "Age",
  sex: "Sex",
  barangay: "Barangay",
  classification: "Classification",
  status: "Status",
};

/**
 * The column a reader may not hide: the name.
 *
 * It carries §43's resident code and the link into the record, so a row with
 * it hidden is a row nobody can identify or act on — a table of ages and
 * barangays belonging to no one. Every other column is a detail the reader can
 * decide they do not need for the task in front of them, which is §50's
 * "column visibility" and story 16's "so that the table fits my task".
 *
 * Pinned rather than merely defaulted-on, because the state is persisted: a
 * reader who hid it once would come back to an unusable table and have no
 * obvious way to recover, the control being in a menu above a table they can
 * no longer read.
 */
export const PINNED_RESIDENT_COLUMN = "name" satisfies ResidentColumn;

/** The columns the menu offers, which is every one but the name. */
export const HIDEABLE_RESIDENT_COLUMNS = RESIDENT_COLUMNS.filter(
  (column) => column !== PINNED_RESIDENT_COLUMN,
);

/**
 * The sort key a column heading links to, or `null` for a column that is not
 * an order.
 *
 * The only place `RESIDENT_COLUMNS` and `RESIDENT_SORTS` are compared, and it
 * narrows rather than asserting: `classification` is a column and not a sort,
 * so it answers `null` and the heading renders as words. A sort key added to
 * the contract for a column that does not exist here would not become
 * clickable by accident, and a column added here is not sortable until the
 * contract says it is.
 */
export function sortableResidentColumn(
  column: ResidentColumn,
): ResidentSort | null {
  return RESIDENT_SORTS.includes(column as ResidentSort)
    ? (column as ResidentSort)
    : null;
}
