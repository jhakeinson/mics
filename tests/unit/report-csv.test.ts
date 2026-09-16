import { describe, expect, it } from "vitest";

import {
  csvDocument,
  csvDocumentStream,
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

/**
 * **#131's streaming encoder, and the two things a comment cannot establish**
 * (PRD §54, §82).
 *
 * §54's export no longer builds a string: at §82's scale that spends the
 * function's memory and most of its time limit before a byte reaches the
 * reader. `csvDocumentStream` writes the same file as `csvDocument` as the
 * rows arrive — and both halves of that sentence are asserted here, because
 * both are easy to believe without checking.
 *
 * **"The same file"** is a byte comparison against `csvDocument`, not a
 * re-statement of the quoting rules. Two encoders that agreed when they were
 * written are two encoders, and the one that is not tested against the
 * specification is the one that drifts.
 *
 * **"As the rows arrive"** is a gate the test itself holds shut. The row
 * source below yields a row and then waits on a promise nobody has resolved,
 * so the whole file *cannot* have been produced; if the reader can pull bytes
 * anyway, the stream is streaming. A timing comparison would say the same
 * thing less reliably on a shared machine, and an assertion that the body is a
 * `ReadableStream` would say nothing at all — a buffered string in a
 * `Response` is one too.
 */
describe("§54's file, written as it is read (#131)", () => {
  const HEADER = ["Resident code", "Name", "Mobile number"];
  const ROWS = [
    ["RES-000001", "Peña, María José", "+639171234567"],
    ["RES-000002", 'Reyes "Boy" Santos, Jr.', null],
    ["RES-000003", "Dela Cruz\nSitio Ilaya", ""],
  ] as const;

  async function* iterate(
    rows: readonly (readonly (string | null | undefined)[])[],
  ): AsyncGenerator<readonly (string | null | undefined)[]> {
    for (const row of rows) {
      yield row;
    }
  }

  /** The whole stream, decoded — the bytes a caller would have saved. */
  async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];

    for (;;) {
      const next = await reader.read();

      if (next.done === true) break;

      chunks.push(next.value);
    }

    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      new Uint8Array(chunks.flatMap((chunk) => [...chunk])),
    );
  }

  it("is byte-identical to the buffered document", async () => {
    expect(await drain(csvDocumentStream(HEADER, iterate(ROWS)))).toBe(
      csvDocument(HEADER, ROWS),
    );
  });

  it("is byte-identical to the buffered document for no rows at all", async () => {
    // The header and its terminator, and nothing else. A filtered export that
    // matched nobody is a file a reader has to be able to open and see is
    // empty, rather than a zero-byte download.
    expect(await drain(csvDocumentStream(HEADER, iterate([])))).toBe(
      csvDocument(HEADER, []),
    );
  });

  it("is byte-identical over a file larger than one chunk", async () => {
    // Past the sixteen-kibibyte chunk bound, so the comparison is over a
    // stream that enqueued many times rather than once — which is where a
    // separator dropped at a chunk seam would show.
    const many = Array.from({ length: 2_000 }, (unused, index) => [
      `RES-${String(index).padStart(6, "0")}`,
      "Peña, María José",
      null,
    ]);

    expect(await drain(csvDocumentStream(HEADER, iterate(many)))).toBe(
      csvDocument(HEADER, many),
    );
  });

  it("hands over the header before the row source has been asked for anything", async () => {
    let asked = false;

    async function* watched(): AsyncGenerator<readonly string[]> {
      asked = true;
      yield ["RES-000001", "Peña, María José", ""];
    }

    const stream = csvDocumentStream(HEADER, watched());

    /*
      `start` enqueues the mark and the header when the stream is constructed,
      so the response has bytes to send before the generator has run a line.
      Asserted here, between construction and the first read, because reading
      is what starts the source — in §54's export that source is a cursor over
      ten thousand residents, and this is the instant at which the file is
      already partly written and the registry has not been touched.
    */
    expect(asked).toBe(false);

    const first = await stream.getReader().read();

    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(first.value)).toBe(
      `${CSV_BOM}Resident code,Name,Mobile number${CSV_RECORD_SEPARATOR}`,
    );
  });

  it("hands over rows while the source is still producing", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let produced = 0;

    async function* stalling(): AsyncGenerator<readonly string[]> {
      produced += 1;
      yield ["RES-000001", "Alonzo, Ana", ""];

      // The source stops here until the test lets it go. Anything the reader
      // receives from now on was written before the file was finished, which
      // is the claim.
      await held;

      produced += 1;
      yield ["RES-000002", "Bautista, Ben", ""];
    }

    const reader = csvDocumentStream(HEADER, stalling()).getReader();

    // The header, out of `start`, before the source ran.
    await reader.read();

    const rows = reader.read();
    /*
      The first record, out of the first `pull`. The pull is still suspended on
      `held` when this resolves — it has one row and is asking for a second —
      so this chunk is bytes delivered *during* production and not after it.
      That is the criterion, and it is an ordering rather than a duration.
      */
    const first = await Promise.race([
      rows.then((result) => result.value),
      // A losing entrant, so a stream that never delivers fails here rather
      // than hanging the suite until Vitest's timeout.
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
    ]);

    expect(first).toBeDefined();
    expect(new TextDecoder().decode(first)).toContain("RES-000001");
    expect(produced).toBe(1);

    release();

    expect(new TextDecoder().decode((await reader.read()).value)).toContain("RES-000002");
    expect(produced).toBe(2);
  });

  it("closes the row source when the reader gives up", async () => {
    let closed = false;

    async function* abandoned(): AsyncGenerator<readonly string[]> {
      try {
        for (let index = 0; ; index += 1) {
          yield [`RES-${String(index).padStart(6, "0")}`, "Peña, María José", ""];
        }
      } finally {
        closed = true;
      }
    }

    const reader = csvDocumentStream(HEADER, abandoned()).getReader();

    await reader.read();
    await reader.cancel();

    /*
      A reader who closes the tab half way down a ten-thousand-resident file
      must stop the cursor, not leave it suspended having already paid for the
      pages it asked for. `cancel` calls the iterator's own `return`, which is
      what runs the generator's `finally`.
    */
    expect(closed).toBe(true);
  });

  it("reports a failing row source by ending the stream in error", async () => {
    async function* broken(): AsyncGenerator<readonly string[]> {
      yield ["RES-000001", "Alonzo, Ana", ""];

      throw new Error("the connection was reset");
    }

    const reader = csvDocumentStream(HEADER, broken()).getReader();

    await reader.read();

    /*
      Once the header is on the wire the status line is spent, so a database
      failure part-way down cannot become §85's JSON — it can only truncate the
      download. Stated here because it is the one thing streaming costs, and
      the route's own comment points at this assertion for it. Everything that
      can *refuse* the request is resolved before the stream is built.
    */
    await expect(async () => {
      for (;;) {
        const next = await reader.read();

        if (next.done === true) return;
      }
    }).rejects.toThrow("the connection was reset");
  });
});
