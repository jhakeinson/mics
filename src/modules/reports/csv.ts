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
 * **This is the function #131 replaces and the only one.** It is the single
 * place that needs every row in memory at once; `csvRecord` above does not,
 * which is why a `ReadableStream` that writes the mark, then the header, then
 * one `csvRecord` per row as the cursor yields it produces a byte-identical
 * file. Nothing else in this module has to change for that.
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
