import {
  AGE_GROUP_LABELS,
  RESIDENT_STATUS_LABELS,
  SEX_LABELS,
  residentFullName,
} from "@/app/residents/labels";
import {
  csvDocument,
  residentExportCells,
  residentExportHeader,
  type ResidentExportColumn,
  type ResidentExportRecord,
} from "@/modules/reports";
import { classifyOnBasis } from "@/modules/residents/classification";
import type { ResidentClassificationBasis } from "@/modules/residents/classification";
import type { ResidentExportRow } from "@/modules/residents";

/**
 * §54's file, composed out of the rows the registry answered with (PRD §40,
 * §50, §54; #128).
 *
 * ## Why the rendering is here and not in `@/modules/reports`
 *
 * `MALE` and `SENIOR` are the column's vocabulary; *Male* and *Senior citizen*
 * are the words §50's table has printed since #75, and they live beside that
 * table in `@/app/residents/labels` because the registration form and the
 * resident's page render the same two value sets. **A file that spelled them
 * differently from the screen it was exported from would be the screen and the
 * file describing the same person in two vocabularies** — which is exactly the
 * divergence that file exists to prevent (CODING_STANDARDS 9.3).
 *
 * So the labels are imported rather than restated, and this composition lives
 * in the route's own folder rather than in the module: nothing under
 * `src/modules` imports from `src/app`, and putting a label map into the
 * reports module would be the second copy.
 *
 * ## Where #131's seam is, exactly
 *
 * `residentExportCsv` below is the **only** function in the whole export that
 * needs every row at once, and it is the only one #131 has to change. It
 * becomes a `ReadableStream` that writes `CSV_BOM`, then `csvRecord(header)`,
 * then one `csvRecord` per row as `exportResidents` yields it — and everything
 * it calls stays as it is, because a CSV record is encoded from its own fields
 * and nothing else. The route handler above changes by one line: the stream
 * rather than the string.
 *
 * Unchanged by that, and deliberately so: the RFC 4180 encoder and the
 * byte-order mark (`@/modules/reports/csv`), the header derived from §21.3
 * (`@/modules/reports/resident-export`), the file name
 * (`@/modules/reports/filename`), the authorizer, and the query contract. #132
 * adds an audit write around the handler and touches none of them either.
 */

/**
 * One row of the register as one row of the file.
 *
 * **The basis is the caller's, resolved once for the request**, and this
 * function takes it rather than resolving one: §40's age and group are derived
 * at read time from the municipality's thresholds against a day, and a file
 * whose rows were classified against two days — an export that crossed
 * midnight — would hold two answers to the same question (ADR-0020, #75). It
 * is the same basis `exportResidents` filtered by, so §52's *senior citizen*
 * filter and the *Senior citizen* in the Classification column cannot
 * disagree.
 *
 * The age is a string here because every cell is: `csvField` encodes text, and
 * a number formatted at the edge of the file rather than in the encoder is one
 * less thing the encoder has to know. Plain digits and no thousands separator
 * — an age has no need of one, and a spreadsheet reads `47` as a number.
 */
export function residentExportRecord(
  row: ResidentExportRow,
  basis: ResidentClassificationBasis,
): ResidentExportRecord {
  const classification = classifyOnBasis(row.dateOfBirth, basis);

  return {
    residentCode: row.residentCode,
    // The four name parts in the order a Philippine form prints them, from the
    // same function the table and the record's page render (§39).
    name: residentFullName(row),
    // The stored calendar day, exactly as §50's table prints it: `YYYY-MM-DD`
    // is unambiguous in every locale, sorts as text, and is what a spreadsheet
    // recognises as a date without being told which of the first two numbers
    // is the month.
    dateOfBirth: row.dateOfBirth,
    age: String(classification.age),
    sex: SEX_LABELS[row.sex],
    barangay: row.barangayName,
    classification: AGE_GROUP_LABELS[classification.ageGroup],
    status: RESIDENT_STATUS_LABELS[row.status],
    // `null` and never `""`, so the distinction the type makes survives to the
    // encoder: both render as an empty field, and both mean "no number
    // recorded" — because a reader who may not see numbers has no such column
    // at all (`residentExportColumns`).
    mobileNumber: row.mobileNumber,
  };
}

/**
 * The whole file as a string: the mark, the header this caller's permissions
 * earned, and one record per resident in the order the registry answered.
 *
 * The columns are resolved by the caller and handed in, so the header and every
 * row are projected through *one* reading of §21.3 — a header derived
 * separately from the rows is how a withheld column becomes a shifted one.
 */
export function residentExportCsv(
  rows: readonly ResidentExportRow[],
  options: {
    readonly columns: readonly ResidentExportColumn[];
    readonly basis: ResidentClassificationBasis;
  },
): string {
  return csvDocument(
    residentExportHeader(options.columns),
    rows.map((row) =>
      residentExportCells(residentExportRecord(row, options.basis), options.columns),
    ),
  );
}
