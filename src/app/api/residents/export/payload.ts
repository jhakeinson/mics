import {
  AGE_GROUP_LABELS,
  RESIDENT_STATUS_LABELS,
  SEX_LABELS,
  residentFullName,
} from "@/app/residents/labels";
import {
  csvDocumentStream,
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
 * ## #131 took the seam #128 left, and left the rest alone
 *
 * `residentExportCsv` was the only function in the whole export that needed
 * every row at once, and #128 said so here. It is now
 * `residentExportCsvStream`, which writes the mark, the header and one record
 * per row as `streamResidentExport` yields them — and the prediction held
 * exactly: **nothing else changed**. The RFC 4180 encoder and the byte-order
 * mark (`@/modules/reports/csv`) gained a second entry point and lost nothing;
 * the header derived from §21.3 (`@/modules/reports/resident-export`), the
 * file name (`@/modules/reports/filename`), the authorizer, the query contract
 * and `residentExportRecord` below are untouched. The route handler changed by
 * two lines — an iterable rather than an awaited array, and the stream rather
 * than the string.
 *
 * ## Where #132's audit write goes
 *
 * **Before the stream is constructed, in the route handler, and awaited
 * there.** That is the only position that satisfies "written before the bytes
 * are returned": once `apiDownload` holds the stream the response is on its
 * way, and a write after that is a record of an export the reader already has.
 * The route has everything such a row needs at that point — the scoped
 * context, the filters as `residentListQuery` parsed them, the tenant and the
 * basis — and a throw from it is still §85's JSON, because no chunk has been
 * enqueued yet.
 *
 * **What it will not have there is the row count**, and that is the one real
 * interaction between the two tickets. A streamed export does not know how
 * many residents it holds until it has sent them. #132 has three honest
 * options and the choice is its own: record the export without a count; count
 * separately before streaming, over the *same* predicate (that is §50's own
 * total — an index-only scan on a vacuumed table, and cheap, per
 * `docs/runbooks/scale-proof.md`, which also records that it needs `VACUUM`
 * rather than merely `ANALYZE` to stay one); or write the row *after* the
 * stream completes and accept that a cancelled download leaves no entry. This
 * file supports all three — `streamResidentExport` is an iterable #132 may
 * wrap to count as it passes.
 */

/**
 * One row of the register as one row of the file.
 *
 * **The basis is the caller's, resolved once for the request**, and this
 * function takes it rather than resolving one: §40's age and group are derived
 * at read time from the municipality's thresholds against a day, and a file
 * whose rows were classified against two days — an export that crossed
 * midnight — would hold two answers to the same question (ADR-0020, #75). It
 * is the same basis `streamResidentExport` filtered by, so §52's *senior citizen*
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
 * The whole file as a stream of bytes: the mark, the header this caller's
 * permissions earned, and one record per resident in the order the registry
 * answered — each written as the cursor reaches it (#131).
 *
 * The columns are resolved by the caller and handed in, so the header and every
 * row are projected through *one* reading of §21.3 — a header derived
 * separately from the rows is how a withheld column becomes a shifted one. The
 * basis likewise, and a long file is where that stops being theoretical: one
 * basis for the whole export means a §40 label on the last resident is
 * computed against the same day and the same thresholds as the §52 filter
 * that put the first one there, however many pages the cursor walked and
 * whether or not it crossed midnight (ADR-0020).
 *
 * **The projection is lazy, and that is the point.** `cells` is an async
 * generator, so a resident becomes a record, then cells, then a line of text,
 * then bytes on the wire — one resident at a time. #128's version built three
 * arrays of ten thousand before the first of them was needed. Nothing in this
 * function now holds more than one row, and `csvDocumentStream` holds one
 * chunk.
 *
 * An `AsyncIterable<ResidentExportRow>` rather than the repository's generator
 * type, because that is all this needs and it is what keeps the composition
 * testable without a database: `tests/unit/report-csv.test.ts` drives it from
 * a hand-written generator it can hold open mid-file.
 */
export function residentExportCsvStream(
  rows: AsyncIterable<ResidentExportRow>,
  options: {
    readonly columns: readonly ResidentExportColumn[];
    readonly basis: ResidentClassificationBasis;
  },
): ReadableStream<Uint8Array> {
  async function* cells(): AsyncGenerator<readonly (string | null)[]> {
    for await (const row of rows) {
      yield residentExportCells(
        residentExportRecord(row, options.basis),
        options.columns,
      );
    }
  }

  return csvDocumentStream(residentExportHeader(options.columns), cells());
}
