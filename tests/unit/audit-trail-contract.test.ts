import { describe, expect, it } from "vitest";

import { auditTrailParams } from "@/app/audit/query";
import {
  auditTrailQuery,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from "@/modules/audit/list-contract";

/**
 * Ticket #106 (PRD §46, §50.1, §82, CODING_STANDARDS 2.1, 6.5): the window
 * lives in the address, and a reload or a shared link comes back as the same
 * page.
 *
 * Both halves of that are pure and are tested directly (CODING_STANDARDS 8.1):
 * the schema the address is read with, and the function the address is written
 * with. They are each other's inverse, which is what makes a link stable —
 * a page whose parse and print disagreed would move under a reader who pressed
 * reload.
 */

describe("the window a viewer is asked for", () => {
  it("is the first page when the address carries nothing", () => {
    expect(auditTrailQuery.parse({})).toEqual({ limit: DEFAULT_PAGE_SIZE, offset: 0 });
  });

  it("reads the window a link carries", () => {
    expect(auditTrailQuery.parse({ limit: "50", offset: "100" })).toEqual({
      limit: 50,
      offset: 100,
    });
  });

  it("never throws, whatever the address holds", () => {
    // A hand-edited parameter, a stale link, a colleague's paste. An
    // investigation nobody can be locked out of by one of those is the point.
    for (const params of [
      { limit: "everything" },
      { limit: "-1" },
      { offset: "-40" },
      { limit: String(MAX_PAGE_SIZE + 1) },
      { limit: "1.5" },
      "not an object at all",
      null,
    ]) {
      expect(() => auditTrailQuery.parse(params)).not.toThrow();
    }
  });

  it("falls back to the first page rather than clamping to the ceiling", () => {
    // The answer every other unusable value gets here, and the payload echoes
    // back the window it used so a caller can see what they were served.
    expect(auditTrailQuery.parse({ limit: String(MAX_PAGE_SIZE + 1) }).limit).toBe(
      DEFAULT_PAGE_SIZE,
    );
  });

  it("names no municipality and no barangay, in either direction", () => {
    // zod strips what the schema does not name, so a tenant appended to the
    // query string takes no part in the answer (§14, CODING_STANDARDS 1.1).
    const parsed = auditTrailQuery.parse({
      limit: "10",
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    });

    expect(parsed).toEqual({ limit: 10, offset: 0 });
  });
});

describe("the address a viewer is linked by", () => {
  it("round-trips, so a reload and a shared link return the same page", () => {
    const query = auditTrailQuery.parse({ limit: "25", offset: "75" });
    const address = new URL(`http://example.test/audit${auditTrailParams(query)}`);

    expect(auditTrailQuery.parse(Object.fromEntries(address.searchParams))).toEqual(query);
  });

  it("names the window it means, and leaves the first page bare of an offset", () => {
    // The page size is always spelled, because it is what the pager steps by
    // and §82's ceiling can make it differ from what was asked for; the offset
    // is not, so the first page's address is the shortest that names it.
    expect(auditTrailParams({ limit: DEFAULT_PAGE_SIZE, offset: 0 })).toBe(
      `?limit=${DEFAULT_PAGE_SIZE}`,
    );
  });
});
