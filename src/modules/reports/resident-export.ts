import type { RequestContext } from "@/lib/auth/request-context";
import { hasPermission, type OrganizationPermission } from "@/lib/authorization/permissions";
// The narrow file rather than the barrel: `contact.ts` is one constant and
// imports nothing, so naming §51's grant here pulls no repository in with it
// (CODING_STANDARDS 6.6).
import { RESIDENT_CONTACT_PERMISSION } from "@/modules/residents/contact";

/**
 * Which columns §54's export of the registry has, for whom (PRD §50, §50.1,
 * §53, §54, §21.3, §73; #128).
 *
 * **Pure.** It reads a permission off a resolved context and nothing else — no
 * database, no drizzle, no request — so the whole of the disclosure rule is
 * assertable in a unit test (CODING_STANDARDS 8.1), and #131's streaming
 * producer derives its header from exactly this function without changing it.
 *
 * ## The columns come from the permission, never from the screen
 *
 * §50.1 makes column visibility *client state*: which columns a reader has
 * hidden lives in `localStorage` and is read by `src/app/residents/use-visible-columns.ts`,
 * which imports nothing that could reach an address and is imported by nothing
 * that builds one. So a hidden column cannot travel to the server, and this
 * function has nothing to consult even if it wanted to.
 *
 * That is a decision rather than an accident of where the state sits. An
 * export shaped by the browser would mean two readers holding the same
 * permissions get different files from the same filters, and the one who had
 * tidied their table away last week would quietly export less than they meant
 * to. What a file holds is what the reader is *entitled to* hold, which is a
 * server question with a server answer.
 *
 * ## A withheld column is absent, not blank
 *
 * `RESIDENT_CONTACT_PERMISSION` is the only restriction today, and the
 * treatment of it is §73's data minimization taken literally: a reader without
 * it gets a file with no *Mobile number* heading at all. A present-but-empty
 * column would state something false and something true, both of them harmful
 * — false, because an empty field in this file means "no number recorded";
 * true, because the heading would tell the reader a number exists and was
 * withheld from them. A header row is the part of a spreadsheet that gets
 * pasted into a mail, a memo and a second file, so it is the last place to put
 * a fact about somebody's access.
 *
 * The repository refuses to *select* the column for the same caller
 * (`streamResidentExport`), so the value never leaves the database either. Two
 * mechanisms, one constant: both read `RESIDENT_CONTACT_PERMISSION` from
 * `@/modules/residents/contact`, which is the single spelling of the grant
 * (CODING_STANDARDS 1.3).
 */

/**
 * One resident, as a row of the file: every value already rendered as the
 * words a reader sees.
 *
 * Rendered rather than raw, and the boundary is deliberate. `MALE` and
 * `SENIOR` are the column's vocabulary and not a clerk's, and §50's table has
 * written them as *Male* and *Senior citizen* since #75 — a file that
 * disagreed with the screen it was exported from would be the screen and the
 * file describing the same person differently (CODING_STANDARDS 9.3). The
 * labels live beside the table in `src/app/residents/labels.ts`, so the
 * *rendering* is the route's (`src/app/api/residents/export/payload.ts`) and
 * this module stays free of `src/app`.
 *
 * `mobileNumber` is `string | null` where the rest are `string`, and that is
 * the type saying what the rule is: it is the one value that may be absent
 * because the reader may not have it, as well as absent because the resident
 * has none. The column table below is what tells those two apart.
 */
export type ResidentExportRecord = {
  readonly residentCode: string;
  readonly name: string;
  readonly dateOfBirth: string;
  readonly age: string;
  readonly sex: string;
  readonly barangay: string;
  readonly classification: string;
  readonly status: string;
  readonly mobileNumber: string | null;
};

/**
 * One column of the file: the field it reads, the heading a person sees, and
 * the grant it requires if it requires one.
 *
 * `permission` absent means every caller who may export at all gets the
 * column, which is the ordinary case and reads better than `permission: null`
 * on eight of nine entries.
 */
export type ResidentExportColumn = {
  readonly key: keyof ResidentExportRecord;
  readonly header: string;
  readonly permission?: OrganizationPermission;
};

/**
 * §50's table as a file, in the order a person reads it.
 *
 * **The resident code first**, which is the one departure from the screen's
 * order and is what a file needs that a table does not: §43's identifier is
 * how a row in a spreadsheet is matched back to a record in MICS, and a person
 * scanning a printed column of them wants it at the left margin. On screen it
 * travels *inside* the name cell because the name is the link.
 *
 * Then §50's seven, in §50's order, so somebody comparing the file against the
 * page is comparing columns in the same sequence.
 *
 * **Then the mobile number, last**, and its position is not arbitrary either:
 * it is the column some readers do not get, so putting it at the end means two
 * readers' files agree column-for-column for as far as the narrower one goes.
 * A restricted column in the middle would shift every column after it and make
 * the two files impossible to lay side by side.
 *
 * Annotated `readonly ResidentExportColumn[]` rather than left `as const`,
 * because `key` is `keyof ResidentExportRecord`: a column naming a field the
 * record does not have is a compile error here, and a field renamed there is a
 * compile error here too rather than a heading standing over the wrong values.
 * (`as const` would widen nothing and narrow `permission` off the entries that
 * do not carry one, which is the opposite of useful.)
 */
export const RESIDENT_EXPORT_COLUMNS: readonly ResidentExportColumn[] = [
  { key: "residentCode", header: "Resident code" },
  { key: "name", header: "Name" },
  { key: "dateOfBirth", header: "Date of birth" },
  { key: "age", header: "Age" },
  { key: "sex", header: "Sex" },
  { key: "barangay", header: "Barangay" },
  { key: "classification", header: "Classification" },
  { key: "status", header: "Status" },
  {
    key: "mobileNumber",
    header: "Mobile number",
    // Worth reading `./contact.ts` for before assuming who this includes,
    // because §54's central figure is the role it *excludes*. The constant is
    // `org:resident:update`: §21.3 has no contact-read key, so the grant that
    // carries the number is the one held by the people who maintain a record —
    // a barangay's own staff and the municipal administrator. The municipal
    // employee, who is exactly who §54 describes exporting for consolidation,
    // reads every barangay and does **not** hold it, so their file has eight
    // columns and no mobile number. That is §21.3's shape rather than a choice
    // made here, and it is the reason "a role without the permission" in this
    // ticket's acceptance criteria means "a role without update".
    permission: RESIDENT_CONTACT_PERMISSION,
  },
];

/**
 * The columns *this* caller's file has.
 *
 * Filtered rather than blanked, which is the whole of the rule above. The
 * result is what the header is written from and what each row is projected
 * through, so a column that is not here cannot appear as a heading *or* as a
 * comma — the two cannot drift, because there is one list.
 *
 * A `RequestContext` rather than a scoped one: this is §21.3's half of
 * authorization on its own and says nothing about which rows (§22.1,
 * CODING_STANDARDS 1.3). Which residents is the repository's predicate and is
 * not this function's question.
 */
export function residentExportColumns(
  context: RequestContext,
): readonly ResidentExportColumn[] {
  return RESIDENT_EXPORT_COLUMNS.filter(
    (column) => column.permission === undefined || hasPermission(context, column.permission),
  );
}

/** The header record, as the strings `csvRecord` encodes. */
export function residentExportHeader(
  columns: readonly ResidentExportColumn[],
): readonly string[] {
  return columns.map((column) => column.header);
}

/**
 * One resident's record, projected through the same columns the header was
 * written from.
 *
 * Takes the columns rather than the context, so a file cannot be encoded with
 * a header derived from one reading of the permission and rows derived from
 * another — the caller resolves the columns once and hands them to both
 * (#131's stream does the same).
 */
export function residentExportCells(
  record: ResidentExportRecord,
  columns: readonly ResidentExportColumn[],
): readonly (string | null)[] {
  return columns.map((column) => record[column.key]);
}
