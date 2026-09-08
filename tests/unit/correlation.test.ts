import { describe, expect, it } from "vitest";

import {
  CORRELATION_HEADER,
  UNKNOWN_CORRELATION_ID,
  applyCorrelationId,
  newCorrelationId,
  readCorrelationId,
} from "@/lib/logging/correlation";

describe("newCorrelationId", () => {
  it("mints a distinct id every call", () => {
    const ids = new Set(Array.from({ length: 100 }, () => newCorrelationId()));

    expect(ids.size).toBe(100);
  });
});

describe("applyCorrelationId", () => {
  it("sets the correlation id header", () => {
    const headers = new Headers();

    const id = applyCorrelationId(headers);

    expect(headers.get(CORRELATION_HEADER)).toBe(id);
  });

  it("discards an inbound copy so a client cannot choose the id", () => {
    const headers = new Headers({ [CORRELATION_HEADER]: "client-chosen" });

    const id = applyCorrelationId(headers);

    expect(id).not.toBe("client-chosen");
    expect(headers.get(CORRELATION_HEADER)).toBe(id);
    // A Headers object joins repeated values with ", "; the inbound value must
    // not survive alongside ours.
    expect(headers.get(CORRELATION_HEADER)).not.toContain("client-chosen");
  });

  it("leaves other headers alone", () => {
    const headers = new Headers({ host: "sanroque.mics.example.com" });

    applyCorrelationId(headers);

    expect(headers.get("host")).toBe("sanroque.mics.example.com");
  });

  it("gives two requests two distinct ids", () => {
    // The ids two overlapping requests read back are covered in
    // tests/unit/logging-server.test.ts, where the requests interleave.
    expect(applyCorrelationId(new Headers())).not.toBe(applyCorrelationId(new Headers()));
  });
});

describe("readCorrelationId", () => {
  it("returns the id the middleware set", () => {
    const headers = new Headers();
    const id = applyCorrelationId(headers);

    expect(readCorrelationId(headers)).toBe(id);
  });

  it("returns the sentinel for an id we did not mint", () => {
    // Only reachable on a path the middleware matcher skips, but the invariant
    // that a client cannot choose the id must not rest on that regex.
    expect(readCorrelationId(new Headers({ [CORRELATION_HEADER]: "client-chosen" }))).toBe(
      UNKNOWN_CORRELATION_ID,
    );
  });

  it("returns the sentinel when the header is absent or blank", () => {
    // The middleware matcher skips static assets, and unit-level callers have
    // no request at all, so absence is expected rather than exceptional
    // (CODING_STANDARDS 2.1).
    expect(readCorrelationId(new Headers())).toBe(UNKNOWN_CORRELATION_ID);
    expect(readCorrelationId(new Headers({ [CORRELATION_HEADER]: "   " }))).toBe(
      UNKNOWN_CORRELATION_ID,
    );
  });
});
