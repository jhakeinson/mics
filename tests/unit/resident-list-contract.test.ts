import { describe, expect, it } from "vitest";

import { residentListItemPayload } from "@/app/api/residents/payload";
import {
  nextDirection,
  residentListParams,
  residentListAddress,
} from "@/app/residents/query";
import type { ResidentClassification } from "@/modules/residents/classification";
import {
  DEFAULT_RESIDENT_PAGE_SIZE,
  DEFAULT_RESIDENT_SORT,
  DEFAULT_RESIDENT_SORT_DIRECTION,
  MAX_RESIDENT_PAGE_SIZE,
  residentListQuery,
  RESIDENT_SORTS,
  type ResidentListQuery,
} from "@/modules/residents/list-contract";
import type { ResidentListRow } from "@/modules/residents/repository";
import { MAX_RESIDENT_SEARCH_LENGTH } from "@/modules/residents/search";

/**
 * §50's list contract and the address it is carried in, at the seam where both
 * are pure (PRD §50, §50.1, §82, CODING_STANDARDS 2.1, 2.4, 8.1; #77).
 *
 * Two properties matter most here and neither is about a happy path.
 *
 * The first is negative: there is no field for a municipality and none for a
 * barangay, so a caller appending either is appending something that takes no
 * part in the answer (§14, §22.1, CODING_STANDARDS 1.1). What the repository
 * *does* with the tenant and the actor's scope is
 * `tests/integration/resident-list.test.ts`'s; this is the structural half,
 * and it is the one somebody adding a field "for convenience" would lose
 * silently.
 *
 * The second is that **nothing here throws on a query string**. §77 asks for
 * an unparseable or absent parameter to yield the first page rather than an
 * error, which is what lets a hand-edited address render a page instead of an
 * error boundary. That is a property of every field at once, so it is asserted
 * over every field at once.
 */

/** A query as the contract produces one, for the address helpers to work on. */
const FIRST_PAGE: ResidentListQuery = {
  sort: "name",
  direction: "asc",
  limit: DEFAULT_RESIDENT_PAGE_SIZE,
  offset: 0,
};

describe("the list contract's defaults (§50.1)", () => {
  it("answers an empty query string with the first page, in the registry's own order", () => {
    expect(residentListQuery.parse({})).toEqual({
      sort: DEFAULT_RESIDENT_SORT,
      direction: DEFAULT_RESIDENT_SORT_DIRECTION,
      limit: DEFAULT_RESIDENT_PAGE_SIZE,
      offset: 0,
    });
    // §83 indexes `last_name` for exactly this: the resting order of a
    // municipal register is alphabetical.
    expect(DEFAULT_RESIDENT_SORT).toBe("name");
    expect(DEFAULT_RESIDENT_SORT_DIRECTION).toBe("asc");
  });

  it("takes the window and the order a caller does supply", () => {
    expect(
      residentListQuery.parse({
        limit: "50",
        offset: "100",
        sort: "dateOfBirth",
        direction: "desc",
      }),
    ).toEqual({ limit: 50, offset: 100, sort: "dateOfBirth", direction: "desc" });
  });
});

describe("an unusable parameter (§77, CODING_STANDARDS 2.1)", () => {
  /**
   * Every way one field can be unusable, against every field. A `.catch` that
   * was dropped from one of them would otherwise only be noticed by the caller
   * who hand-edited that particular parameter.
   */
  const UNUSABLE = [
    "nonsense",
    "",
    "-1",
    "1.5",
    "9e99",
    "null",
    "[object Object]",
  ];

  /**
   * The one field these are not all unusable *for*: every string above is a
   * perfectly good thing to type into a search box, so the sweep below asserts
   * the fallback of the other four and this asserts the term travelled.
   */
  const SEARCHABLE = UNUSABLE.filter((value) => value.trim().length > 0);

  it.each(UNUSABLE)("yields the first page rather than an error: %s", (value) => {
    for (const field of ["limit", "offset", "sort", "direction", "q"]) {
      const parsed = residentListQuery.parse({ [field]: value });

      expect(
        () => residentListQuery.parse({ [field]: value }),
        `${field}=${value} must not throw`,
      ).not.toThrow();
      // The field that could not be read falls back; the rest are the
      // defaults, because nothing else was asked for. `q` is the exception and
      // not a bug: a search box takes text, so "nonsense" is a term rather
      // than an unusable value (see `SEARCHABLE`).
      expect(parsed).toEqual({
        sort: DEFAULT_RESIDENT_SORT,
        direction: DEFAULT_RESIDENT_SORT_DIRECTION,
        limit: DEFAULT_RESIDENT_PAGE_SIZE,
        offset: 0,
        ...(field === "q" && SEARCHABLE.includes(value) ? { q: value } : {}),
      });
    }
  });

  it("treats an unusable search term as no search rather than as no page", () => {
    // A term longer than the ceiling, or one with nothing in it, is the
    // unsearched registry — not a 422 and not a term matching nobody.
    for (const q of ["", "   ", "a".repeat(MAX_RESIDENT_SEARCH_LENGTH + 1)]) {
      expect(residentListQuery.parse({ q }).q, JSON.stringify(q)).toBeUndefined();
    }

    // And the ceiling itself is searchable; it is a ceiling, not an exclusive
    // bound.
    expect(
      residentListQuery.parse({ q: "a".repeat(MAX_RESIDENT_SEARCH_LENGTH) }).q,
    ).toHaveLength(MAX_RESIDENT_SEARCH_LENGTH);
  });

  it("falls back per field, so one bad parameter does not discard a good one", () => {
    // The point of `.catch` on each field rather than on the object: the
    // caller asked for a page size and a sort, and only one of them was
    // unreadable.
    expect(
      residentListQuery.parse({ limit: "5", offset: "20", sort: "sideways" }),
    ).toEqual({
      limit: 5,
      offset: 20,
      sort: DEFAULT_RESIDENT_SORT,
      direction: DEFAULT_RESIDENT_SORT_DIRECTION,
    });
  });

  it("parses anything at all without throwing", () => {
    for (const input of [undefined, null, "", 0, [], "a string"]) {
      expect(() => residentListQuery.parse(input), `${String(input)}`).not.toThrow();
    }
  });
});

describe("§82's page-size ceiling", () => {
  it("refuses a page larger than the ceiling and serves the ordinary one", () => {
    expect(residentListQuery.parse({ limit: "1000" }).limit).toBe(
      DEFAULT_RESIDENT_PAGE_SIZE,
    );
    // The ceiling itself is servable; it is a ceiling, not an exclusive bound.
    expect(residentListQuery.parse({ limit: String(MAX_RESIDENT_PAGE_SIZE) }).limit).toBe(
      MAX_RESIDENT_PAGE_SIZE,
    );
    expect(
      residentListQuery.parse({ limit: String(MAX_RESIDENT_PAGE_SIZE + 1) }).limit,
    ).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
  });

  it("refuses a page of nothing", () => {
    // A zero-row page would be an endpoint that reports a total and serves
    // nothing, which is a request nobody means to make.
    expect(residentListQuery.parse({ limit: "0" }).limit).toBe(
      DEFAULT_RESIDENT_PAGE_SIZE,
    );
  });
});

describe("what the contract will not carry (§14, §22.1)", () => {
  it("has no field for a municipality or a barangay, however one is spelled", () => {
    const parsed = residentListQuery.parse({
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
      municipality_id: "spoofed",
      barangay: "San Isidro",
      scope: "MUNICIPALITY",
      deletedAt: "null",
    });

    expect(Object.keys(parsed).sort()).toEqual([
      "direction",
      "limit",
      "offset",
      "sort",
    ]);
    // And no `q`, because none was asked for: the absent term is the whole
    // registry rather than an empty search.
    expect(parsed.q).toBeUndefined();
    expect(JSON.stringify(parsed)).not.toContain("spoofed");
    expect(JSON.stringify(parsed)).not.toContain("San Isidro");
  });

  it("orders only by the closed set of columns", () => {
    // A caller-supplied column name reaches an `ORDER BY`, so the set is
    // closed and anything outside it is the default rather than a column name
    // the database is asked about.
    for (const sort of RESIDENT_SORTS) {
      expect(residentListQuery.parse({ sort }).sort).toBe(sort);
    }

    for (const sort of ["id", "normalizedName", "mobileNumber", "municipality_id"]) {
      expect(residentListQuery.parse({ sort }).sort).toBe(DEFAULT_RESIDENT_SORT);
    }
  });

  it("does not offer §40's classification as an order of its own (ADR-0020)", () => {
    // Ordering by the group is ordering by the age it buckets, so there is one
    // key and not two — and a second one would have to reproduce the
    // municipality's thresholds in SQL to break its own ties.
    expect(RESIDENT_SORTS).not.toContain("classification");
    expect(RESIDENT_SORTS).not.toContain("ageGroup");
    expect(RESIDENT_SORTS).toContain("age");
  });
});

describe("the address the screen links to (§50.1, CODING_STANDARDS 6.5)", () => {
  it("round-trips: what the page renders is what the route parses back", () => {
    const query: ResidentListQuery = {
      sort: "barangay",
      direction: "desc",
      limit: 50,
      offset: 100,
    };
    const params = new URLSearchParams(residentListParams(query).slice(1));

    expect(residentListQuery.parse(Object.fromEntries(params))).toEqual(query);
  });

  it("round-trips a term and a sort together, which is what a shared link is", () => {
    // §78's shareability claim in one assertion: the address a searching
    // reader is looking at parses back to the same request, so the recipient
    // is answered with the same rows in the same order.
    const query: ResidentListQuery = {
      q: "Dela Cruz, Juan",
      sort: "dateOfBirth",
      direction: "desc",
      limit: 20,
      offset: 40,
    };
    const params = new URLSearchParams(residentListParams(query).slice(1));

    expect(residentListQuery.parse(Object.fromEntries(params))).toEqual(query);
  });

  it("keeps the sort in the address while a term is present", () => {
    // The sort links go quiet rather than disappearing, and the sort itself
    // goes nowhere — which is what lets clearing the term restore the order
    // the reader last chose rather than the registry's default (#78).
    const address = residentListParams({ ...FIRST_PAGE, q: "pena", sort: "age" });

    expect(address).toContain("q=pena");
    expect(address).toContain("sort=age");
    // Absent when there is no term, so the unsearched registry has one URL.
    expect(residentListParams(FIRST_PAGE)).not.toContain("q=");
  });

  it("resets the window when the term changes, and clears it by dropping it", () => {
    const onPageSix = { ...FIRST_PAGE, q: "cruz", offset: 100 };

    // Page six of the registry is not page six of a search, and may not
    // exist at all.
    expect(residentListAddress(onPageSix, { q: "reyes" })).not.toContain("offset");
    // Clearing keeps the reader's sort and gives back the whole registry.
    const cleared = residentListAddress(onPageSix, { q: undefined });

    expect(cleared).not.toContain("q=");
    expect(cleared).toContain(`sort=${onPageSix.sort}`);
  });

  it("leaves the first page's address bare, so one page has one URL", () => {
    expect(residentListParams(FIRST_PAGE)).not.toContain("offset");
    expect(residentListParams({ ...FIRST_PAGE, offset: 20 })).toContain("offset=20");
  });

  it("resets the window when the order changes, and honours a window that is asked for", () => {
    const onPageSix = { ...FIRST_PAGE, offset: 100 };

    // Page six of one ordering is not page six of another; keeping the offset
    // is how a re-sorted list comes back looking like it skipped the start.
    expect(residentListAddress(onPageSix, { sort: "age" })).not.toContain("offset");
    expect(residentListAddress(onPageSix, { offset: 120 })).toContain("offset=120");
  });

  it("starts a new column ascending and flips the current one", () => {
    expect(nextDirection(FIRST_PAGE, "age")).toBe("asc");
    expect(nextDirection(FIRST_PAGE, "name")).toBe("desc");
    expect(nextDirection({ ...FIRST_PAGE, direction: "desc" }, "name")).toBe("asc");
  });
});

describe("a row on the wire (§50, §73)", () => {
  const ROW: ResidentListRow = {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
    residentCode: "RES-000123",
    barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    barangayName: "San Isidro",
    firstName: "Juan",
    middleName: "Santos",
    lastName: "Dela Cruz",
    suffix: "Jr.",
    dateOfBirth: "1990-01-15",
    sex: "MALE",
    status: "ACTIVE",
  };

  const CLASSIFICATION: ResidentClassification = {
    age: 36,
    ageGroup: "ADULT",
    isMinor: false,
    isSenior: false,
    asOf: "2026-01-15",
  };

  it("carries §50's columns and §40's reading, and no contact detail", () => {
    const payload = residentListItemPayload(ROW, { classification: CLASSIFICATION });

    expect(payload).toEqual({ ...ROW, classification: CLASSIFICATION });
    // §51's "mobile number where permitted" is the resident's own page's
    // question, one record at a time. A list is the last place a contact
    // detail should travel to be hidden by CSS (§73).
    expect(Object.keys(payload)).not.toContain("mobileNumber");
    expect(Object.keys(payload)).not.toContain("email");
    // The normalized columns are matching machinery and never travel
    // (ADR-0007).
    expect(Object.keys(payload)).not.toContain("normalizedName");
    expect(Object.keys(payload)).not.toContain("normalizedPhone");
    // And no municipality id: every row belongs to the hostname's tenant, and
    // echoing one back would suggest a caller could have named another (§14).
    expect(Object.keys(payload)).not.toContain("municipalityId");
  });

  it("takes the classification rather than deriving one", () => {
    // The shape is what forces one basis per request: this function cannot
    // reach a database, so a caller mapping a page has to have resolved the
    // municipality's thresholds once, before the map (ADR-0020, #75).
    const other: ResidentClassification = { ...CLASSIFICATION, age: 7, ageGroup: "MINOR", isMinor: true };

    expect(
      residentListItemPayload(ROW, { classification: other }).classification,
    ).toEqual(other);
  });
});
