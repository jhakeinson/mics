/**
 * RFC 4180, as the one encoder every export in this module writes through
 * (PRD §53, §54; #128).
 *
 * **Pure, and free of the database, of zod and of drizzle.** Nothing here
 * knows what a resident is or who asked for one: it takes strings and returns
 * a string, which is what lets `tests/unit/report-csv.test.ts` assert the
 * quoting rules directly rather than through a route (CODING_STANDARDS 8.1).
 * It is also what makes it #131's seam — a streaming producer replaces the row
 * *source* and keeps calling `csvRecord` per row, because a CSV record is
 * encoded from its own fields and from nothing else.
 *
 * **Why an encoder at all, rather than joining with commas.** The registry
 * holds names people actually have: `Dela Cruz, Jr.` carries a comma, an
 * address's additional information carries a newline, and a business name in a
 * purok carries a quote. Any of the three joined naively produces a file that
 * a spreadsheet reads as a different number of columns than the header
 * declares — silently, and one row out of thousands. That is the defect this
 * file exists to make impossible.
 */

/**
 * The byte-order mark, which is not decoration.
 *
 * Excel on Windows reads a `.csv` in the machine's legacy code page unless the
 * file opens with one, so `Peña` arrives as `PeÃ±a` and a clerk has to walk an
 * import wizard to repair it — for a municipality whose register is full of
 * `ñ` and of Spanish-derived surnames, on every file (§54's "opens in
 * spreadsheet software without repair"). Three bytes buy that away.
 *
 * Written as the escape rather than as the character itself: `U+FEFF` is
 * invisible, and a literal one in a source file is a character a reader cannot
 * see, a diff cannot show and an editor can silently eat. The response encodes
 * UTF-8, so this at the head of the string *is* `EF BB BF` on the wire — which
 * keeps the encoding decision out of this pure file.
 */
export const CSV_BOM = "\uFEFF";

/**
 * The record separator RFC 4180 names: CRLF, and not the platform's newline.
 *
 * A bare LF is what every tool on this machine would produce and is read
 * correctly by most spreadsheets — but "most" is the problem, and the
 * specification is unambiguous. A file that has to survive being mailed to
 * whoever opens it is not the place to be liberal.
 */
export const CSV_RECORD_SEPARATOR = "\r\n";

/** The media type, with the charset, because the BOM alone does not tell a
 * browser how to decode what it is about to save. */
export const CSV_CONTENT_TYPE = "text/csv; charset=utf-8";

/**
 * The characters that force a field to be quoted: the delimiter, the quote
 * itself, and either half of a line break.
 *
 * `\r` and `\n` are both listed rather than only the pair, because a value can
 * hold one without the other — a textarea submitted from a Unix browser holds
 * bare LFs — and an unquoted lone LF ends the record just as surely as a CRLF
 * does.
 */
const MUST_QUOTE = /[",\r\n]/;

/**
 * One field, quoted exactly when it has to be and never otherwise.
 *
 * **`null` and `undefined` are the empty field**, which is the whole of how an
 * absent value is reported: two adjacent commas. Not the word `null`, and not
 * `N/A` — a spreadsheet reads an empty field as blank and every other spelling
 * as text somebody then has to filter out (§54).
 *
 * That is deliberately *not* the same statement as a withheld column. A field
 * this reader may not see is absent from the header entirely and contributes
 * no comma at all; see `residentExportColumns`. An empty field here says "this
 * resident has no value recorded", which is true.
 *
 * Quoted only when needed rather than always, although always would be legal:
 * an unquoted file is what a person expects to see when they open one in a
 * text editor to check it, and the rows that *are* quoted then stand out as
 * the ones carrying something unusual.
 *
 * **Formula injection is knowingly not mitigated here**, and the reason is
 * that every mitigation changes the value. A field beginning `=`, `+`, `-` or
 * `@` is evaluated as a formula by Excel and by Sheets, and the standard
 * defence is to prefix it with a quote or a tab — which is a different string
 * from the one in the register, and #128's own criterion is that values
 * round-trip. The register's free-text fields are typed by authenticated staff
 * of the same municipality and audited (§46), so the exposure is a colleague
 * rather than the public. Mitigating it is a decision about what an export
 * *is* and belongs in a ticket of its own rather than in this function.
 */
export function csvField(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") {
    return "";
  }

  return MUST_QUOTE.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** One record: the fields encoded and joined by the delimiter, with no
 * separator of its own — `csvDocument` and #131's stream each decide how
 * records are terminated. */
export function csvRecord(fields: readonly (string | null | undefined)[]): string {
  return fields.map(csvField).join(",");
}

/**
 * A whole file: the mark, the header, the rows, and a trailing separator.
 *
 * The trailing separator is optional in RFC 4180 and is written anyway,
 * because `wc -l` and every line-oriented tool count a final record without
 * one as no record at all — and an export whose last resident disappears from
 * a `grep -c` is an export nobody trusts.
 *
 * **Kept beside `csvDocumentStream` rather than replaced by it** (#131). It is
 * the function that needs every row in memory at once, which is why §54's
 * export no longer calls it — but it is also the *definition* of the file, in
 * fourteen readable lines, and `tests/unit/report-csv.test.ts` asserts that
 * the stream's bytes are these bytes for the same header and the same rows. A
 * streaming encoder with nothing to be identical to is a streaming encoder
 * whose quoting can drift from the specification one record at a time.
 */
export function csvDocument(
  header: readonly string[],
  rows: Iterable<readonly (string | null | undefined)[]>,
): string {
  let document = CSV_BOM + csvRecord(header) + CSV_RECORD_SEPARATOR;

  for (const row of rows) {
    document += csvRecord(row) + CSV_RECORD_SEPARATOR;
  }

  return document;
}

/**
 * How many records the stream keeps queued ahead of the reader (#131).
 *
 * The stream enqueues **one record per chunk**, which is the only shape that
 * makes "written as it is read" true of a *slow* source as well as a fast one.
 * The obvious alternative — accumulate until there are sixteen kibibytes and
 * then enqueue — was written first and is wrong in exactly the case this
 * ticket is about: a `pull` that waits for a full chunk waits on the row
 * source, so nothing reaches the reader until enough rows have been produced
 * to fill one. With a cursor that answers a thousand rows at a time it would
 * look identical; with one that answers slowly it would buffer, which is the
 * behaviour being removed.
 *
 * The cost of a chunk per record is an enqueue and a `TextEncoder` call per
 * resident, and it is **measured rather than assumed**:
 * `tests/scale/resident-export-scale.test.ts` drives §54's whole export to
 * bytes at ten thousand residents and records 83 ms for the file against 59 ms
 * for the rows alone — so the projection, §40's per-row labels, RFC 4180 and
 * the encoder together are about 2.5 microseconds a resident
 * (`docs/runbooks/scale-proof.md`). Buffering them back up would save a few
 * milliseconds at the price of the property above.
 *
 * What the queue depth pays back is the other half: deeper than one means the
 * producer is asked for the next record before the consumer has taken the
 * last, so the encoding of record *n + 1* overlaps the writing of record *n*
 * rather than alternating with it. Sixty-four is a few kilobytes of registry
 * rows in flight — enough to keep the socket fed, small enough to be
 * back-pressure rather than a buffer.
 */
const QUEUED_RECORDS = 64;

/**
 * **The same file, written as it is read** (#131, §54, §82).
 *
 * `csvDocument` above builds the whole string and is the single place that
 * needs every row at once. At §82's scale that is the memory limit and the
 * time limit of the function spent before the caller receives a byte: ten
 * thousand residents materialised as rows, then as records, then as one
 * string, and only then a response. This is the same file with the buffer
 * taken out — the mark, the header, then one `csvRecord` per row as the source
 * yields it.
 *
 * **Byte-identical to `csvDocument` for the same input**, which is asserted
 * rather than claimed (`tests/unit/report-csv.test.ts`, over an empty file, a
 * small one and one of two thousand records). Nothing about the encoding is
 * re-decided here: `csvRecord` and `CSV_RECORD_SEPARATOR` are the same two the
 * buffered document is built from, so a change to RFC 4180's quoting lands in
 * both at once. That is the whole reason #128 put the encoder in a pure file
 * and left a record un-terminated — a record is encoded from its own fields
 * and from nothing else, so it does not care whether it is the fourth of
 * twelve or the four-thousandth of an unknown number.
 *
 * ## The header goes out before the first row is asked for
 *
 * The mark and the header record are enqueued in `start`, which runs when the
 * stream is constructed and before anything has pulled from it — so the
 * response has bytes to send before the row source has been iterated once.
 * That is the narrow, checkable form of §82's requirement; the broad one is
 * that each `pull` takes exactly one record and returns, so a reader receives
 * the first resident while the source is still producing the second. The unit
 * test holds a source open mid-file to assert precisely that, rather than
 * comparing two durations on a shared machine.
 *
 * ## An `AsyncIterable`, not a row array and not a database
 *
 * The parameter is the smallest thing that can express "rows, eventually, in
 * order", which keeps this file as free of the registry as `csvDocument` is:
 * it is unit-tested against a hand-written async generator with no database,
 * no request and no drizzle (CODING_STANDARDS 8.1). The repository's cursor
 * (`streamResidentExport`) satisfies it because an async generator is one.
 *
 * ## Cancellation and failure
 *
 * `cancel` calls the iterator's own `return`, so a reader who closes the tab
 * mid-download runs the generator's cleanup and no further statement is sent.
 * Without it the cursor would keep its place in a suspended generator and the
 * pages already asked for would be paid for by nobody.
 *
 * A **failure part-way through cannot become §85's JSON**, and that is worth
 * stating where it is decided rather than discovering it in an incident. Once
 * the header is on the wire the status line and the headers are spent; an
 * error from the row source can only `error()` the stream, which the caller
 * receives as a truncated download. Everything that *can* refuse a request —
 * authorization, the scope key, the tenant, the classification basis — is
 * resolved by the route before this function is called, so a refusal is still
 * a well-formed error contract. What is left is a database failure mid-file,
 * which is reported by the stream ending early and by the correlation id
 * already on the response (§86).
 */
export function csvDocumentStream(
  header: readonly string[],
  rows: AsyncIterable<readonly (string | null | undefined)[]>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = rows[Symbol.asyncIterator]();

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(
          encoder.encode(CSV_BOM + csvRecord(header) + CSV_RECORD_SEPARATOR),
        );
      },
      async pull(controller) {
        const next = await iterator.next();

        if (next.done === true) {
          controller.close();

          return;
        }

        controller.enqueue(encoder.encode(csvRecord(next.value) + CSV_RECORD_SEPARATOR));
      },
      async cancel(reason) {
        await iterator.return?.(reason);
      },
    },
    new CountQueuingStrategy({ highWaterMark: QUEUED_RECORDS }),
  );
}
