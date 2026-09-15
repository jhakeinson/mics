import { describe, expect, it } from "vitest";

import {
  csvDocument,
  csvField,
  csvRecord,
  CSV_BOM,
  CSV_CONTENT_TYPE,
  CSV_RECORD_SEPARATOR,
} from "@/modules/reports/csv";

/**
 * Ticket #128's encoder (PRD §53, §54): RFC 4180, and a file that opens in a
 * spreadsheet without repair.
 *
 * Pure, so the whole format is proved without a database, a request or a
 * browser (CODING_STANDARDS 8.1). What the integration suite proves is that the
 * *rows* are the registry's; this proves that whatever rows it is given survive
 * being written down.
 *
 * **Every claim here is a real Philippine civil-registry value.** A suffix
 * carries a comma, an address's additional information carries a newline, a
 * business name in a purok carries a quote, and half the surnames carry an
 * accent. Each of those, encoded naively, produces a file a spreadsheet reads
 * as a different number of columns than the header declares — silently, and one
 * row in a thousand. That is what this file exists to make impossible.
 */

/**
 * The file read back the way a spreadsheet reads it: records split on CRLF,
 * fields split with RFC 4180's quoting honoured.
 *
 * A parser rather than assertions on the raw text, deliberately. Asserting that
 * a field came out as `"Dela Cruz, Jr."` proves the quoting *we* wrote; parsing
 * it back and finding one field holding `Dela Cruz, Jr.` proves the thing that
 * actually matters, which is that the value round-trips. It is a few lines
 * because RFC 4180 is a few lines.
 */
function parseCsv(document: string): string[][] {
  const body = document.startsWith(CSV_BOM) ? document.slice(CSV_BOM.length) : document;
  const records: string[][] = [];

  let record: string[] = [];
  let field = "";
  let quoted = false;
  let index = 0;

  while (index < body.length) {
    const character = body[index]!;

    if (quoted) {
      if (character === '"') {
        if (body[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }

        quoted = false;
        index += 1;
        continue;
      }

      field += character;
      index += 1;
      continue;
    }

    if (character === '"' && field === "") {
      quoted = true;
      index += 1;
      continue;
    }

    if (character === ",") {
      record.push(field);
      field = "";
      index += 1;
      continue;
    }

    if (body.startsWith(CSV_RECORD_SEPARATOR, index)) {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      index += CSV_RECORD_SEPARATOR.length;
      continue;
    }

    field += character;
    index += 1;
  }

  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  return records;
}

describe("a field carries its value and nothing else (§54)", () => {
  it("leaves an ordinary value unquoted", () => {
    // Legal either way; unquoted is what a person expects to see when they open
    // the file in a text editor to check it, which makes the quoted rows stand
    // out as the ones holding something unusual.
    expect(csvField("Juan Dela Cruz")).toBe("Juan Dela Cruz");
  });

  it("quotes a value holding the delimiter", () => {
    expect(csvField("Dela Cruz, Jr.")).toBe('"Dela Cruz, Jr."');
  });

  it("doubles a quote and wraps the field", () => {
    expect(csvField('Sitio "Bagong Silang"')).toBe('"Sitio ""Bagong Silang"""');
  });

  it.each([
    ["a line feed", "Blk 4 Lot 12\nPurok 3"],
    ["a carriage return", "Blk 4 Lot 12\rPurok 3"],
    ["a CRLF pair", "Blk 4 Lot 12\r\nPurok 3"],
  ])("quotes a value broken by %s", (_label, value) => {
    // Each half on its own, not only the pair: a textarea submitted from a Unix
    // browser holds bare line feeds, and an unquoted one ends the record just as
    // surely as a CRLF does.
    expect(csvField(value)).toBe(`"${value}"`);
  });

  it("leaves an accented value exactly as it was written", () => {
    // Never transliterated: `normalizeResidentName` unaccents for *matching*
    // (ADR-0007), and a file is not matching. The register says Peña.
    expect(csvField("Peña")).toBe("Peña");
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["an empty string", ""],
  ])("writes %s as the empty field", (_label, value) => {
    // Not "null", not "N/A": a spreadsheet reads an empty field as blank and
    // every other spelling as text somebody then has to filter out.
    expect(csvField(value)).toBe("");
  });
});

describe("a record is its fields, encoded (§54)", () => {
  it("joins with the delimiter and terminates nothing", () => {
    // No separator of its own: `csvDocument` decides how records are
    // terminated, and #131's stream decides it identically.
    expect(csvRecord(["RES-000001", "Peña", null])).toBe("RES-000001,Peña,");
  });

  it("keeps the arity of the record whatever the fields hold", () => {
    const record = csvRecord(["a,b", 'c"d', "e\nf"]);

    expect(parseCsv(record + CSV_RECORD_SEPARATOR)[0]).toEqual(["a,b", 'c"d', "e\nf"]);
  });
});

describe("a document is what a spreadsheet opens (§54)", () => {
  const HEADER = ["Resident code", "Name", "Mobile number"];
  const ROWS = [
    ["RES-000001", "Peña, María José", "+639171234567"],
    ["RES-000002", 'Reyes "Boy" Santos, Jr.', null],
    ["RES-000003", "Dela Cruz\nSitio Ilaya", ""],
  ] as const;

  it("opens with the byte-order mark", () => {
    // Three bytes, and without them Excel on Windows reads the file in the
    // machine's legacy code page: `Peña` arrives as `PeÃ±a`, on every file, in
    // a municipality whose register is full of them.
    expect(csvDocument(HEADER, ROWS).startsWith(CSV_BOM)).toBe(true);
  });

  it("separates records with CRLF and terminates the last one", () => {
    const document = csvDocument(HEADER, []);

    // The trailing separator is optional in RFC 4180 and written anyway: a
    // final record without one is no record at all to `wc -l` and to every
    // line-oriented tool.
    expect(document).toBe(`${CSV_BOM}Resident code,Name,Mobile number\r\n`);
  });

  it("round-trips commas, quotes, newlines, accents and empty values", () => {
    const parsed = parseCsv(csvDocument(HEADER, ROWS));

    expect(parsed).toEqual([
      [...HEADER],
      ["RES-000001", "Peña, María José", "+639171234567"],
      // Both spellings of absent arrive as the empty field, which is what a
      // spreadsheet shows as a blank cell.
      ["RES-000002", 'Reyes "Boy" Santos, Jr.', ""],
      ["RES-000003", "Dela Cruz\nSitio Ilaya", ""],
    ]);
  });

  it("gives every record the header's arity, however the values are shaped", () => {
    const parsed = parseCsv(csvDocument(HEADER, ROWS));

    // The defect this encoder exists to prevent, stated directly: a row that
    // shears by one column is a row whose values are all under the wrong
    // headings from there on.
    for (const record of parsed) {
      expect(record).toHaveLength(HEADER.length);
    }
  });

  it("names the charset on the media type", () => {
    // The mark tells a spreadsheet; the header tells the browser what it is
    // about to save.
    expect(CSV_CONTENT_TYPE).toBe("text/csv; charset=utf-8");
  });
});
