import { describe, expect, it } from "vitest";

import {
  DEFAULT_REPORT_SORT,
  DEFAULT_REPORT_SORT_DIRECTION,
  orderedReportRows,
  reportQuery,
  REPORT_SORTS,
} from "@/modules/reports/query-contract";
import {
  nextReportDirection,
  reportAddress,
  reportParams,
} from "@/app/reports/query";

/**
 * What a §53 report's address carries, and what it deliberately cannot
 * (PRD §50.1, §53; CODING_STANDARDS 2.1, 6.5; #127).
 *
 * Pure zod and one pure address builder, so no database and no environment
 * (CODING_STANDARDS 8.1). Four claims, and #129 to #133 inherit every one of
 * them by spreading their own fields into this contract:
 *
 * 1. **Total** — no input makes the parse throw, so a hand-edited parameter
 *    yields the ordinary report rather than an error boundary.
 * 2. **Per-field forgiving** — one unusable parameter does not discard the
 *    ones beside it.
 * 3. **Nothing names a tenant**, so a barangay reader's report covers their
 *    own barangay however the address is shaped.
 * 4. **A round trip** — what the parser reads, the address builder writes, and
 *    a shared link reloads as the same report.
 */

describe("a report's parameters are total (CODING_STANDARDS 2.1)", () => {
  it("answers the ordinary report for an empty address", () => {
    expect(reportQuery.parse({})).toEqual({
      sort: DEFAULT_REPORT_SORT,
      direction: DEFAULT_REPORT_SORT_DIRECTION,
    });
  });

  it("answers the ordinary report for anything that is not parameters at all", () => {
    // The outer `.catch`, reached by something that is not an object of
    // parameters. A route handler must not 500 because a caller sent nonsense.
    for (const nonsense of [null, undefined, "?sort=total", 7, [], true]) {
      expect(reportQuery.parse(nonsense)).toEqual({
        sort: DEFAULT_REPORT_SORT,
        direction: DEFAULT_REPORT_SORT_DIRECTION,
      });
    }
  });

  it("falls back per field rather than discarding the address", () => {
    // `?sort=nonsense&direction=asc` keeps the direction and quietly re-sorts,
    // which is the property the registry's list contract has and the reason
    // each field carries its own `.catch`.
    expect(reportQuery.parse({ sort: "nonsense", direction: "asc" })).toEqual({
      sort: DEFAULT_REPORT_SORT,
      direction: "asc",
    });
    expect(reportQuery.parse({ sort: "name", direction: "sideways" })).toEqual({
      sort: "name",
      direction: DEFAULT_REPORT_SORT_DIRECTION,
    });
  });

  it("accepts every declared sort", () => {
    for (const sort of REPORT_SORTS) {
      expect(reportQuery.parse({ sort }).sort).toBe(sort);
    }
  });

  it("rests on the order §48's own widget reads in", () => {
    // A reader who opens the report from the dashboard should not have to
    // re-find the row they were looking at.
    expect(DEFAULT_REPORT_SORT).toBe("total");
    expect(DEFAULT_REPORT_SORT_DIRECTION).toBe("desc");
  });
});

describe("no parameter names a tenant (§14, §22.1, CODING_STANDARDS 1.1)", () => {
  it("strips a municipality, a barangay and a scope appended by hand", () => {
    const parsed = reportQuery.parse({
      sort: "name",
      direction: "asc",
      municipalityId: "00000000-0000-4000-8000-000000000001",
      barangayId: "00000000-0000-4000-8000-000000000002",
      scope: "MUNICIPALITY",
    });

    // zod strips what the schema does not name, so a caller who appends one of
    // these appends something that takes no part in the answer. The aggregate
    // behind the report takes no such parameter either — this is the first of
    // two reasons the same fact holds.
    expect(parsed).toEqual({ sort: "name", direction: "asc" });
    expect(Object.keys(parsed).sort()).toEqual(["direction", "sort"]);
  });

  it("carries only the ordering, so the whole contract is auditable at a glance", () => {
    expect(Object.keys(reportQuery.parse({})).sort()).toEqual(["direction", "sort"]);
  });
});

describe("the address is the state (§50.1, CODING_STANDARDS 6.5)", () => {
  it("round-trips: what is parsed is what is written, and back", () => {
    for (const sort of REPORT_SORTS) {
      for (const direction of ["asc", "desc"] as const) {
        const query = reportQuery.parse({ sort, direction });
        const address = reportParams(query);
        const reloaded = reportQuery.parse(
          Object.fromEntries(new URLSearchParams(address)),
        );

        // A shared link reloads as the same report. This is the acceptance
        // criterion stated as the equation it is.
        expect(reloaded).toEqual(query);
      }
    }
  });

  it("writes both fields even at their defaults", () => {
    // So a column header's href is this builder over a query with one field
    // replaced, rather than a URL assembled per control.
    expect(reportParams(reportQuery.parse({}))).toBe("?sort=total&direction=desc");
  });

  it("replaces one field and leaves the rest alone", () => {
    const query = reportQuery.parse({ sort: "total", direction: "desc" });

    expect(reportAddress(query, { sort: "name" })).toBe("?sort=name&direction=desc");
    expect(reportAddress(query, {})).toBe(reportParams(query));
  });
});

describe("clicking a column header", () => {
  it("reads a name A to Z and a figure largest first on the first click", () => {
    const query = reportQuery.parse({ sort: "total", direction: "desc" });

    // A report's difference from the registry's `nextDirection`, and
    // deliberate: "which barangay has the most" is what clicking *Residents*
    // means, so a first click landing on the smallest would be a click nobody
    // wants.
    expect(nextReportDirection(query, "name")).toBe("asc");
    expect(nextReportDirection(reportQuery.parse({ sort: "name" }), "total")).toBe(
      "desc",
    );
  });

  it("flips the column already in effect", () => {
    expect(
      nextReportDirection(reportQuery.parse({ sort: "name", direction: "asc" }), "name"),
    ).toBe("desc");
    expect(
      nextReportDirection(reportQuery.parse({ sort: "name", direction: "desc" }), "name"),
    ).toBe("asc");
  });
});

describe("the order the rows are answered in", () => {
  /** The aggregate's own output order: total desc, then name asc. */
  const rows = [
    { name: "Barangay 1", total: 3 },
    { name: "Poblacion", total: 2 },
    { name: "Bagong Silang", total: 1 },
    { name: "San Isidro", total: 0 },
  ];

  it("defaults to the dashboard's order, unchanged", () => {
    expect(orderedReportRows(rows, reportQuery.parse({})).map((row) => row.name)).toEqual(
      ["Barangay 1", "Poblacion", "Bagong Silang", "San Isidro"],
    );
  });

  it("orders by name when the address says so", () => {
    expect(
      orderedReportRows(rows, reportQuery.parse({ sort: "name", direction: "asc" })).map(
        (row) => row.name,
      ),
    ).toEqual(["Bagong Silang", "Barangay 1", "Poblacion", "San Isidro"]);
  });

  it("orders by the smallest figure first when asked", () => {
    expect(
      orderedReportRows(rows, reportQuery.parse({ sort: "total", direction: "asc" })).map(
        (row) => row.total,
      ),
    ).toEqual([0, 1, 2, 3]);
  });

  it("drops nothing and adds nothing, whatever the order", () => {
    // Not a page of rows reduced afterwards: every barangay the aggregate
    // answered with is in the report, including the ones at zero
    // (CODING_STANDARDS 4.7).
    for (const sort of REPORT_SORTS) {
      const ordered = orderedReportRows(rows, reportQuery.parse({ sort }));

      expect(ordered).toHaveLength(rows.length);
      expect(ordered.map((row) => row.name).sort()).toEqual(
        rows.map((row) => row.name).sort(),
      );
    }
  });

  it("keeps a total order, so two loads of one address cannot swap rows", () => {
    const tied = [
      { name: "Alpha", total: 0 },
      { name: "Beta", total: 0 },
      { name: "Gamma", total: 0 },
    ];

    // The comparison is stable and the input already carries the aggregate's
    // tiebreak, so rows the chosen key cannot separate keep that order.
    expect(
      orderedReportRows(tied, reportQuery.parse({ sort: "total" })).map(
        (row) => row.name,
      ),
    ).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("leaves the caller's array alone", () => {
    const original = [...rows];

    orderedReportRows(rows, reportQuery.parse({ sort: "name" }));

    expect(rows).toEqual(original);
  });
});
