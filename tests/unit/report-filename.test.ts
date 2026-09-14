import { describe, expect, it } from "vitest";

import {
  contentDispositionAttachment,
  exportFilename,
  filenameSlug,
} from "@/modules/reports/filename";

/**
 * Ticket #128's file name (PRD §54): a downloaded file identifies the
 * municipality, what was exported and the day.
 *
 * Pure, so the whole rule is proved without a request or a tenant
 * (CODING_STANDARDS 8.1). The criterion it is about is one nobody notices until
 * a month later: two exports of the same registry, filtered differently, and a
 * question about which of them a figure in a memo came from. `export.csv` and
 * `export (1).csv` cannot answer it.
 */

describe("a name a filesystem, a shell and a mail gateway can all carry", () => {
  it("unaccents rather than encodes", () => {
    // `Peñaranda` percent-encoded is `Pe%C3%B1aranda`, which is legible to no
    // tool on the path and is what produces a download a person has to rename.
    expect(filenameSlug("Peñaranda")).toBe("penaranda");
  });

  it("collapses spaces and punctuation into single hyphens", () => {
    expect(filenameSlug("Santo Niño de Cebu (City)")).toBe("santo-nino-de-cebu-city");
  });

  it("carries no leading or trailing hyphen", () => {
    expect(filenameSlug("  — San Roque —  ")).toBe("san-roque");
  });

  it("answers empty for a name it cannot render as ASCII", () => {
    // Honest rather than half-transliterated; `exportFilename` substitutes a
    // constant, which is asserted below.
    expect(filenameSlug("東京")).toBe("");
  });
});

describe("the three parts §54 asks for", () => {
  it("names the municipality, the export and the day", () => {
    expect(
      exportFilename({ municipality: "San Roque", subject: "residents", on: "2026-09-15" }),
    ).toBe("san-roque-residents-2026-09-15.csv");
  });

  it("still names a municipality whose name slugifies to nothing", () => {
    // Not the municipality's id: an id in a file name is a secret-shaped string
    // a person pastes into a ticket and identifies nothing to the reader.
    expect(exportFilename({ municipality: "東京", subject: "residents", on: "2026-09-15" })).toBe(
      "municipality-residents-2026-09-15.csv",
    );
  });

  it("holds nothing but the characters a URL and a shell pass through", () => {
    const name = exportFilename({
      municipality: 'Ciudad de "Peña", Jr.',
      subject: "residents",
      on: "2026-09-15",
    });

    expect(name).toMatch(/^[a-z0-9-]+\.csv$/);
  });

  it("dates the file by the day it was given rather than by the clock", () => {
    // Passed in rather than read here, for ADR-0020's reason: the day is the
    // registry's, it is already resolved once per request as part of §40's
    // classification basis, and a second reading could put yesterday's date on
    // a file holding today's ages.
    expect(
      exportFilename({ municipality: "San Roque", subject: "residents", on: "2025-01-01" }),
    ).toContain("2025-01-01");
  });
});

describe("the header that makes a browser save it", () => {
  it("is an attachment under the name", () => {
    expect(contentDispositionAttachment("san-roque-residents-2026-09-15.csv")).toBe(
      'attachment; filename="san-roque-residents-2026-09-15.csv"',
    );
  });

  it("cannot be broken out of by a name carrying a quote", () => {
    // Belt and braces — `exportFilename` emits `[a-z0-9-]` — and kept because
    // this function is exported and a header a caller can put a quote into is a
    // header they can put a second directive into (CODING_STANDARDS 2.2).
    expect(contentDispositionAttachment('a"; filename="b')).toBe(
      'attachment; filename="a; filename=b"',
    );
  });
});
