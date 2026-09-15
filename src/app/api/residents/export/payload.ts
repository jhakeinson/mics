import {
  AGE_GROUP_LABELS,
  RESIDENT_STATUS_LABELS,
  SEX_LABELS,
  residentFullName,
} from "@/app/residents/labels";
import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import {
  csvDocumentStream,
  recordReportExport,
  residentExportCells,
  residentExportHeader,
  RESIDENT_EXPORT_ACTION,
  type ResidentExportColumn,
  type ResidentExportRecord,
} from "@/modules/reports";
import { classifyOnBasis } from "@/modules/residents/classification";
import type { ResidentClassificationBasis } from "@/modules/residents/classification";
import { countResidentExport, type ResidentExportRow } from "@/modules/residents";
import {
  RESIDENT_FILTER_FIELDS,
  type ResidentListQuery,
} from "@/modules/residents/list-contract";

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
 * ## Where #132's audit write went, and how the count was settled
 *
 * **Before the stream is constructed, in the route handler, and awaited
 * there** — `auditedExport` below. That is the only position that satisfies
 * "written before the bytes are returned": once `apiDownload` holds the stream
 * the response is on its way, and a write after that is a record of an export
 * the reader already has. A throw from it is still §85's JSON, because no
 * chunk has been enqueued yet.
 *
 * #131 left three options for the count and #132 took the second — a count
 * over the *same* predicate, before the stream opens. The argument that
 * decided it is not the one #131 anticipated, and it is worth stating: **the
 * server never observes "rows received" at any instant.** A generator that ran
 * to completion means the rows were enqueued into a `ReadableStream`;
 * delivery, save and write are the client's. So counting afterwards would be a
 * *different approximation* rather than an exact figure — and it would record
 * nothing at all for the download that was cancelled, which is the case §46
 * wants an entry for most.
 *
 * Given both numbers are approximations, the one that always exists wins. The
 * figure is exact for every export that completes, over-reports for one that
 * did not, and over-reporting is the safe direction for a trail of releases:
 * "up to this many left" is a defensible record and silence about a release
 * that happened is not. `countResidentExport` is where that is argued at
 * length, beside the predicate it shares with the stream.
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

/**
 * Counts §54's export and records it, before the file exists (§46, §54; #132).
 *
 * ## The two statements, in this order, awaited
 *
 * The count first, because the entry carries it; the entry second, because
 * nothing may be sent until it is written. Both are above the stream in the
 * route handler, which is the whole of "the entry is written before the
 * response body is returned".
 *
 * It is one call in the handler rather than two, because what the route should
 * show a reader is the *ordering* — a release is accounted for and only then
 * produced — and not the shape of the record. The shape is here, beside the
 * composition of the file itself, for the reason the rendering is here: both
 * are this route's statement of what §54 means, and neither belongs in
 * `@/modules/reports`, which serves every export.
 *
 * ## What is recorded, and what is deliberately not
 *
 * §52's nine filters and §51's term, **as `residentListQuery` parsed them** —
 * `RESIDENT_FILTER_FIELDS` walked rather than the fields listed again, so a
 * filter added to §52 is recorded on the day it lands, in the same way it
 * reaches the predicate and the file (#79). A filter nobody set is
 * `undefined`, and `recordReportExport` drops it: the entry names the filters
 * that were used, not the ones that exist.
 *
 * **The window is not recorded**, and its absence is a statement. §54's file
 * is the whole filtered set — `streamResidentExport` reads neither `limit` nor
 * `offset` — so recording them would claim a bound the file did not have.
 *
 * **The sort is not recorded either.** §50's order decides the sequence of the
 * rows and not which rows, and an entry that accounts for a release is about
 * what left rather than in what order. `q` is the one non-§52 field that *is*
 * here, because a term narrows the set (§51).
 *
 * The actor and the resolved scope are not passed at all: `recordReportExport`
 * reads both off the context, so the entry's account of who exported and what
 * bounded them cannot disagree with the context the rows were selected under.
 *
 * ## The count
 *
 * `countResidentExport` over the same `ScopedRequestContext`, the same query
 * and the same basis the stream is opened with — which is what makes the
 * counted set and the streamed set one set rather than two that agree today.
 * It is the size of the filtered set at the moment the export opened; that
 * function's note is where the trade-off against an exact tally is argued, and
 * the header of this file is where it is summarised.
 *
 * `db` is a parameter rather than the module client, for the reason
 * `recordReportExport` takes one and the reason every other database call in
 * this route takes one: `src/db/client.ts` makes the driver a choice, and a
 * statement that reached the module-level client could not be driven over the
 * `node-postgres` handle a test forces. The count and the audit row are the
 * only two statements #132 adds to the export path, and neither should be the
 * pair that cannot be.
 *
 * The caller passes the pooled one and opens no transaction: an export is a
 * read (CODING_STANDARDS 4.3), and there is no mutation for the entry to be
 * atomic with.
 */
export async function auditedExport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ResidentListQuery,
  basis: ResidentClassificationBasis,
): Promise<void> {
  const residentCount = await countResidentExport(context, db, query, basis);

  await recordReportExport(context, db, {
    action: RESIDENT_EXPORT_ACTION,
    count: { field: "residentCount", value: residentCount },
    filters: {
      ...Object.fromEntries(RESIDENT_FILTER_FIELDS.map((field) => [field, query[field]])),
      q: query.q,
    },
  });
}
