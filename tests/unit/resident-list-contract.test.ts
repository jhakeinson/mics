import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { residentListItemPayload } from "@/app/api/residents/payload";
import {
  nextDirection,
  residentListParams,
  residentListAddress,
} from "@/app/residents/query";
import {
  HIDEABLE_RESIDENT_COLUMNS,
  PINNED_RESIDENT_COLUMN,
  RESIDENT_COLUMNS,
  RESIDENT_COLUMN_LABELS,
  sortableResidentColumn,
} from "@/app/residents/columns";
import type { ResidentClassification } from "@/modules/residents/classification";
import {
  DEFAULT_RESIDENT_PAGE_SIZE,
  DEFAULT_RESIDENT_SORT,
  DEFAULT_RESIDENT_SORT_DIRECTION,
  MAX_RESIDENT_PAGE_SIZE,
  residentFiltersApplied,
  residentListQuery,
  withoutResidentFilters,
  RESIDENT_FILTER_FIELDS,
  RESIDENT_LIST_STATUSES,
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

/** Every module one of the registry's files imports, by specifier. */
function importsOf(file: string): string[] {
  const source = readFileSync(join(process.cwd(), "src/app/residents", file), "utf8");

  return [...source.matchAll(/^import[^;]*?from "([^"]+)";/gm)].map(
    (match) => match[1]!,
  );
}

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
  /*
    **This assertion changed deliberately in #79** (CODING_STANDARDS 8.5).

    Until then the claim was "no field for a municipality *or a barangay*",
    because §52's filters did not exist and a `barangayId` in the address could
    only have been an attempt to name a scope. §52 asks for a barangay
    *filter*, so the field is now parsed — and the claim it pinned has been
    split rather than relaxed:

    - The municipality is still nowhere, in any spelling. That half is below,
      unchanged, and it is the half CODING_STANDARDS 1.1 is about.
    - That the barangay field cannot *widen* anybody's row set is not a
      property of this parse and never was: it is the repository's, where the
      actor's scope is applied first and the filter is dropped outright for an
      actor whose scope already names one barangay.
      `tests/integration/resident-list.test.ts` asserts it against real
      Postgres, from both sides — a barangay actor naming another barangay, and
      a filter naming another municipality's.

    Relaxing this to "the parse strips whatever it does not want" would have
    discarded the warning the next phase gets, which is why the shape of the
    claim is written out here.
  */
  it("has no field for a municipality, however one is spelled", () => {
    const parsed = residentListQuery.parse({
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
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
    // A barangay by *name* is not the filter either: the filter names a row of
    // `barangays` by id, and a name is not unique across municipalities.
    expect(JSON.stringify(parsed)).not.toContain("San Isidro");
    expect(parsed.barangayId).toBeUndefined();
  });

  it("parses §52's barangay filter, and only as an id", () => {
    const barangayId = "0192f0e1-4c2a-7f3b-8a11-000000000002";

    expect(residentListQuery.parse({ barangayId }).barangayId).toBe(barangayId);
    // Not a name, not a number, not "all" — anything that is not a uuid is no
    // filter rather than a value the database is asked about.
    for (const value of ["San Isidro", "1", "any", ""]) {
      expect(residentListQuery.parse({ barangayId: value }).barangayId).toBeUndefined();
    }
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


/**
 * §52's filters at the same pure seam (PRD §52, §50.1; #79).
 *
 * The value sets, the forgiveness and — the part no other suite can see — that
 * every filter survives a round trip through the address. What the filters
 * *do* to a row set is `tests/integration/resident-list.test.ts`'s, against
 * real SQL; this is the half that decides whether they travel at all.
 */

/** Every one of §52's filters set at once, which is the case that catches a
 * filter that stopped travelling. */
const FILTERED: ResidentListQuery = {
  sort: "dateOfBirth",
  direction: "desc",
  limit: 50,
  offset: 40,
  barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
  ageGroup: "SENIOR",
  sex: "FEMALE",
  civilStatus: "WIDOWED",
  registeredFrom: "2026-01-01",
  registeredTo: "2026-03-31",
  updatedFrom: "2026-02-01",
  updatedTo: "2026-02-28",
  status: "ACTIVE",
};

describe("§52's filters, as the address carries them (#79)", () => {
  it("takes every filter §52 names, and the ticket's list is the contract's", () => {
    const parsed = residentListQuery.parse({
      barangayId: FILTERED.barangayId,
      ageGroup: "SENIOR",
      sex: "FEMALE",
      civilStatus: "WIDOWED",
      registeredFrom: "2026-01-01",
      registeredTo: "2026-03-31",
      updatedFrom: "2026-02-01",
      updatedTo: "2026-02-28",
      status: "ARCHIVED",
    });

    expect(parsed.ageGroup).toBe("SENIOR");
    expect(parsed.sex).toBe("FEMALE");
    expect(parsed.civilStatus).toBe("WIDOWED");
    expect(parsed.registeredFrom).toBe("2026-01-01");
    expect(parsed.registeredTo).toBe("2026-03-31");
    expect(parsed.updatedFrom).toBe("2026-02-01");
    expect(parsed.updatedTo).toBe("2026-02-28");
    expect(parsed.status).toBe("ARCHIVED");

    // §52's list, minus the two Phase 7 owns: minor and senior are readings of
    // the age group rather than filters of their own, and duplicate status has
    // no column yet.
    expect([...RESIDENT_FILTER_FIELDS].sort()).toEqual([
      "ageGroup",
      "barangayId",
      "civilStatus",
      "registeredFrom",
      "registeredTo",
      "sex",
      "status",
      "updatedFrom",
      "updatedTo",
    ]);
  });

  it("offers §47's two states and not §44's merge", () => {
    expect([...RESIDENT_LIST_STATUSES]).toEqual(["ACTIVE", "ARCHIVED"]);
    // Phase 7 sets it and nothing in this phase can, so a filter for it would
    // be a control that always answers with nothing.
    expect(RESIDENT_LIST_STATUSES).not.toContain("MERGED");
  });

  it("treats an unusable filter as no filter rather than as no page", () => {
    const parsed = residentListQuery.parse({
      ageGroup: "PENSIONER",
      sex: "M",
      civilStatus: "COHABITING",
      status: "MERGED",
      registeredFrom: "2026-02-30",
      registeredTo: "last tuesday",
      updatedFrom: "2026/02/01",
      updatedTo: "",
    });

    for (const field of RESIDENT_FILTER_FIELDS) {
      expect(parsed[field], field).toBeUndefined();
    }
    // And the page is still a page: the window and the order survived every
    // one of those (CODING_STANDARDS 2.1).
    expect(parsed.sort).toBe(DEFAULT_RESIDENT_SORT);
    expect(parsed.limit).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
  });

  it("refuses a day that does not exist rather than rolling it forward", () => {
    // `new Date("2026-02-30")` is 2 March. A filter that quietly moved the
    // reader's date would answer a question they did not ask.
    expect(residentListQuery.parse({ registeredFrom: "2026-02-30" }).registeredFrom)
      .toBeUndefined();
    expect(residentListQuery.parse({ registeredFrom: "2024-02-29" }).registeredFrom)
      .toBe("2024-02-29");
  });

  it("keeps a range written backwards, because it means no rows", () => {
    const parsed = residentListQuery.parse({
      registeredFrom: "2026-03-31",
      registeredTo: "2026-01-01",
    });

    // Not swapped and not refused: the empty page with both dates still in the
    // controls is the reader's own evidence of what they typed.
    expect(parsed.registeredFrom).toBe("2026-03-31");
    expect(parsed.registeredTo).toBe("2026-01-01");
  });

  it("round-trips every filter through the address, with the sort and the window", () => {
    const params = new URLSearchParams(residentListParams(FILTERED).slice(1));

    expect(residentListQuery.parse(Object.fromEntries(params))).toEqual(FILTERED);
  });

  it("round-trips a term and the filters together, which is a narrowed search", () => {
    const searched: ResidentListQuery = { ...FILTERED, q: "pena" };
    const params = new URLSearchParams(residentListParams(searched).slice(1));

    // A filter narrows a search rather than replacing it (#78, #79), so both
    // are in one address and both come back.
    expect(residentListQuery.parse(Object.fromEntries(params))).toEqual(searched);
  });

  it("leaves an unfiltered registry's address free of empty filters", () => {
    expect(residentListParams(FIRST_PAGE)).toBe("?sort=name&direction=asc&limit=20");
  });

  it("resets the window when a filter changes, and keeps the filters when it moves", () => {
    // Changing a filter: page three of one filter is not page three of
    // another, so the offset goes.
    const narrowed = new URLSearchParams(
      residentListAddress(FILTERED, { ageGroup: "MINOR" }).slice(1),
    );

    expect(narrowed.get("ageGroup")).toBe("MINOR");
    expect(narrowed.has("offset")).toBe(false);

    // Moving the window: the offset is honoured and every filter travels with
    // it, which is what makes page two of a filtered registry page two of the
    // same rows.
    const moved = residentListQuery.parse(
      Object.fromEntries(
        new URLSearchParams(residentListAddress(FILTERED, { offset: 80 }).slice(1)),
      ),
    );

    expect(moved).toEqual({ ...FILTERED, offset: 80 });
  });

  it("clears every filter at once, and nothing else", () => {
    const searched: ResidentListQuery = { ...FILTERED, q: "pena" };

    expect(residentFiltersApplied(searched)).toBe(true);

    const cleared = withoutResidentFilters(searched);

    expect(residentFiltersApplied(cleared)).toBe(false);
    for (const field of RESIDENT_FILTER_FIELDS) {
      expect(cleared[field], field).toBeUndefined();
    }
    // The reader's term and their order are not filters and are not cleared
    // with them.
    expect(cleared.q).toBe("pena");
    expect(cleared.sort).toBe("dateOfBirth");
    expect(cleared.direction).toBe("desc");
  });

  it("reports no filters on a bare first page", () => {
    expect(residentFiltersApplied(FIRST_PAGE)).toBe(false);
    expect(residentFiltersApplied({ ...FIRST_PAGE, q: "pena" })).toBe(false);
  });
});

/**
 * §50's columns, and the one property that makes column visibility safe:
 * **the column set and the address have nothing to do with each other**
 * (§50.1; #79).
 */
describe("§50's columns and what may be hidden (§50.1, #79)", () => {
  it("names §50's seven columns and labels every one of them", () => {
    expect([...RESIDENT_COLUMNS]).toEqual([
      "name",
      "dateOfBirth",
      "age",
      "sex",
      "barangay",
      "classification",
      "status",
    ]);
    for (const column of RESIDENT_COLUMNS) {
      expect(RESIDENT_COLUMN_LABELS[column], column).toBeTruthy();
    }
  });

  it("offers every column but the name, which identifies the row", () => {
    expect(PINNED_RESIDENT_COLUMN).toBe("name");
    expect(HIDEABLE_RESIDENT_COLUMNS).not.toContain("name");
    expect(HIDEABLE_RESIDENT_COLUMNS).toHaveLength(RESIDENT_COLUMNS.length - 1);
  });

  it("makes every sort a column, and §40's classification a column and not a sort", () => {
    for (const sort of RESIDENT_SORTS) {
      expect(sortableResidentColumn(sort), sort).toBe(sort);
    }

    // Ordering by the group is ordering by the age it buckets (ADR-0020), so
    // the heading is words rather than a link.
    expect(sortableResidentColumn("classification")).toBeNull();
  });

  it("carries no column choice in the address", () => {
    // A filtered, sorted, paged, searched address — everything the screen
    // holds that a colleague is meant to receive — and no column in it. The
    // recipient's own choice applies, which is #79's criterion.
    const address = residentListParams({ ...FILTERED, q: "pena" });

    expect(address).not.toContain("column");
    expect(address).not.toContain("hidden");
    expect(address).not.toContain("visib");
  });

  /**
   * The other half of the same criterion, asserted on the **source** rather
   * than on a value, in the shape `tests/unit/client-server-boundary.test.ts`
   * pins its own boundary.
   *
   * A value cannot express it: `sex` and `status` are legitimately both a
   * filter and a column — a reader narrows by sex and reads the sex column —
   * so the separation is not about the words. It is about the mechanism, and
   * the mechanism is an import: the column state has no way to reach the
   * address, and the address has no way to reach the column state. Written
   * here because it is the property a well-meaning refactor would break by
   * "tidying" the column choice into the query object, and nothing else in the
   * suite would notice.
   */
  it("shares no import between the column state and the address", () => {
    // The specifiers only, so the files stay free to *explain* the separation
    // in prose — which both of them do at length — without the explanation
    // being what this reads.
    const columnState = importsOf("use-visible-columns.ts");
    const address = importsOf("query.ts");

    // The column state reaches no address, no router and no query contract.
    expect(columnState).toEqual(["react", "./columns"]);

    // And the address reaches only the contract it is an address for: nothing
    // about columns, and nothing about the browser's storage.
    expect(address).toEqual(["@/modules/residents/list-contract"]);
  });

  /**
   * The same separation, extended to the surface that makes it matter most:
   * §54's export (#128).
   *
   * A hidden column on screen must not change the file, and this is the
   * structural half of that claim — the *value* half is
   * `tests/unit/resident-list-page.test.tsx` (the control's href carries
   * nothing about columns) and the *rule* half is
   * `tests/unit/resident-export-columns.test.ts` (the header comes from
   * §21.3). What is pinned here is that no refactor can quietly wire the two
   * together: the control that builds the download's address has no import
   * that reaches the browser's column state, and nothing about columns is in
   * its module graph to be tidied into a parameter.
   */
  it("shares no import between the column state and §54's export control", () => {
    const exportControl = importsOf("export-link.tsx");

    // ADR-0004's key, a button, the contract it carries, and the address
    // builder already asserted above. No `./columns`, no
    // `./use-visible-columns`, and nothing from the browser.
    expect(exportControl).toEqual([
      "@/lib/api/scope-key",
      "@/components/ui/button",
      "@/modules/residents/list-contract",
      "./query",
    ]);
  });
});
