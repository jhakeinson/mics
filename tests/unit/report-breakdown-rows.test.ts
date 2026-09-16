import { describe, expect, it } from "vitest";

import { AGE_GROUP_PLURAL_LABELS, CIVIL_STATUS_LABELS, SEX_LABELS } from "@/app/residents/labels";
import {
  breakdownRows,
  orderedReportRows,
  reportOrderingRequested,
  reportQuery,
} from "@/modules/reports/query-contract";
import { AGE_GROUPS } from "@/modules/residents/classification";
import { CIVIL_STATUSES, RESIDENT_SEXES } from "@/modules/residents/contract";

/**
 * #129's three distributions, from the total record on the wire to the rows a
 * table renders (PRD §39, §40, §49, §53; ADR-0020).
 *
 * **The acceptance criterion this file exists for is "a value in a closed set
 * that nobody holds appears at `0` rather than being absent".** §49's
 * aggregates answer with a total record over their column's declared tuple, and
 * that property has to survive every step between the database and the screen:
 * the payload keeps it because it *is* that record (`ReportBreakdownPayload`),
 * and `breakdownRows` keeps it because it walks the domain's tuple rather than
 * the record's keys. This is where the second half is pinned — including under
 * a record that has lost keys, which is the shape a future reshaping of the
 * payload would produce and the one a walk over `Object.entries` would pass
 * silently.
 *
 * Pure throughout — no database, no request and no clock (CODING_STANDARDS 8.1).
 */

describe("every declared value is a row (§39, §49)", () => {
  it("gives §40's three age groups a row each", () => {
    const rows = breakdownRows(
      AGE_GROUPS,
      { MINOR: 4, ADULT: 9, SENIOR: 2 },
      AGE_GROUP_PLURAL_LABELS,
    );

    expect(rows).toEqual([
      { value: "MINOR", name: "Minors", total: 4 },
      { value: "ADULT", name: "Adults", total: 9 },
      { value: "SENIOR", name: "Senior citizens", total: 2 },
    ]);
  });

  it("gives both of §39's sexes a row, including the one nobody holds", () => {
    const rows = breakdownRows(RESIDENT_SEXES, { MALE: 7, FEMALE: 0 }, SEX_LABELS);

    // A municipality that has registered no women answers a row at zero rather
    // than one row: *nobody here* and *nobody recorded it* are different facts.
    expect(rows).toEqual([
      { value: "MALE", name: "Male", total: 7 },
      { value: "FEMALE", name: "Female", total: 0 },
    ]);
  });

  it("gives all six civil statuses a row when five of them are empty", () => {
    const rows = breakdownRows(
      CIVIL_STATUSES,
      { SINGLE: 3, MARRIED: 0, WIDOWED: 0, SEPARATED: 0, ANNULLED: 0, DIVORCED: 0 },
      CIVIL_STATUS_LABELS,
    );

    expect(rows).toHaveLength(CIVIL_STATUSES.length);
    expect(rows.map((row) => row.value)).toEqual([...CIVIL_STATUSES]);
    // `ANNULLED` and `DIVORCED` are two rows, because they are two different
    // things in Philippine law.
    expect(rows.filter((row) => row.total === 0)).toHaveLength(5);
  });

  it("answers a row at zero for a value the record has lost entirely", () => {
    // The walk is over the tuple and never over the record's keys, so a payload
    // reshaped into "the values somebody holds" would still render every row —
    // absent reads as **zero** rather than as a missing instrument or as a
    // `NaN` in a table cell. Cast because the type forbids exactly this, which
    // is the point: the guarantee is not resting on the type alone.
    const partial = { SINGLE: 3 } as Record<(typeof CIVIL_STATUSES)[number], number>;
    const rows = breakdownRows(CIVIL_STATUSES, partial, CIVIL_STATUS_LABELS);

    expect(rows).toHaveLength(CIVIL_STATUSES.length);
    expect(rows.find((row) => row.value === "WIDOWED")).toEqual({
      value: "WIDOWED",
      name: "Widowed",
      total: 0,
    });
    expect(rows.every((row) => Number.isInteger(row.total))).toBe(true);
  });

  it("carries the domain's own value beside the label, so a row can link", () => {
    // The cell is a clerk's vocabulary and §52's filter is the column's, so a
    // row that carried only its label would have to match a string back to a
    // value to build its link (`src/app/dashboard/metric-links.ts`).
    const rows = breakdownRows(RESIDENT_SEXES, { MALE: 1, FEMALE: 1 }, SEX_LABELS);

    expect(rows.map((row) => row.value)).toEqual([...RESIDENT_SEXES]);
  });
});

describe("the tuple's order is the base order, and it is total", () => {
  it("rests in the domain's declared order rather than the record's", () => {
    const rows = breakdownRows(
      AGE_GROUPS,
      { SENIOR: 1, MINOR: 2, ADULT: 3 },
      AGE_GROUP_PLURAL_LABELS,
    );

    // Age order, whatever order the keys were written in.
    expect(rows.map((row) => row.value)).toEqual([...AGE_GROUPS]);
  });

  it("keeps rows the chosen sort cannot separate in the tuple's order", () => {
    const query = reportQuery.parse({ sort: "total", direction: "desc" });
    const rows = orderedReportRows(
      breakdownRows(
        CIVIL_STATUSES,
        { SINGLE: 0, MARRIED: 0, WIDOWED: 0, SEPARATED: 0, ANNULLED: 0, DIVORCED: 0 },
        CIVIL_STATUS_LABELS,
      ),
      query,
    );

    // Every figure is the same, so nothing separates them and the base order
    // survives — which is what makes two loads of one address the same report.
    expect(rows.map((row) => row.value)).toEqual([...CIVIL_STATUSES]);
  });

  it("orders by the figure when the address asks, and drops nothing", () => {
    const query = reportQuery.parse({ sort: "total", direction: "desc" });
    const rows = orderedReportRows(
      breakdownRows(AGE_GROUPS, { MINOR: 4, ADULT: 9, SENIOR: 0 }, AGE_GROUP_PLURAL_LABELS),
      query,
    );

    expect(rows.map((row) => row.value)).toEqual(["ADULT", "MINOR", "SENIOR"]);
    // The group at zero is still a row after the sort: ordering is not
    // filtering, and the sorted report holds every declared value too.
    expect(rows).toHaveLength(AGE_GROUPS.length);
  });

  it("orders by the label A to Z when the address asks", () => {
    const query = reportQuery.parse({ sort: "name", direction: "asc" });
    const rows = orderedReportRows(
      breakdownRows(AGE_GROUPS, { MINOR: 4, ADULT: 9, SENIOR: 0 }, AGE_GROUP_PLURAL_LABELS),
      query,
    );

    // The words a person reads, not the column's spelling: "Senior citizens"
    // sorts under S and `SENIOR` would have sorted the same way by luck, while
    // "Minors" and `MINOR` would not always.
    expect(rows.map((row) => row.name)).toEqual(["Adults", "Minors", "Senior citizens"]);
  });
});

describe("the labels are the registry's own (CODING_STANDARDS 9.3)", () => {
  it("names a senior citizen as Philippine law does", () => {
    const rows = breakdownRows(AGE_GROUPS, { MINOR: 0, ADULT: 0, SENIOR: 0 }, AGE_GROUP_PLURAL_LABELS);

    // RA 9994's term, plural because the cell sits beside a number.
    expect(rows.find((row) => row.value === "SENIOR")?.name).toBe("Senior citizens");
  });

  it("labels every declared value, so no row renders blank", () => {
    for (const rows of [
      breakdownRows(AGE_GROUPS, { MINOR: 0, ADULT: 0, SENIOR: 0 }, AGE_GROUP_PLURAL_LABELS),
      breakdownRows(RESIDENT_SEXES, { MALE: 0, FEMALE: 0 }, SEX_LABELS),
      breakdownRows(
        CIVIL_STATUSES,
        { SINGLE: 0, MARRIED: 0, WIDOWED: 0, SEPARATED: 0, ANNULLED: 0, DIVORCED: 0 },
        CIVIL_STATUS_LABELS,
      ),
    ]) {
      for (const row of rows) {
        expect(row.name, row.value).not.toBe("");
        expect(row.name, row.value).toBeTypeOf("string");
      }
    }
  });
});

/**
 * #129's resting order for a report over a closed value set.
 *
 * `reportQuery` is total, so every parse yields a `sort` — which means the
 * *parsed* query cannot say whether the reader asked for an ordering or simply
 * opened the report. `reportOrderingRequested` draws that line over the raw
 * address instead, and it is what keeps "Residents by age group" in age order
 * rather than in count order for somebody who arrived from the index.
 */
describe("the bare address means the domain's declared order (#129)", () => {
  it("reports no ordering for an address that names none", () => {
    expect(reportOrderingRequested({})).toBe(false);
  });

  it("reports an ordering when either field is named", () => {
    expect(reportOrderingRequested({ sort: "name" })).toBe(true);
    expect(reportOrderingRequested({ direction: "asc" })).toBe(true);
    expect(reportOrderingRequested({ sort: "total", direction: "desc" })).toBe(true);
  });

  it("reports an ordering even for a value the parse will discard", () => {
    // The reader asked for *something*, and the parse is forgiving rather than
    // refusing — so the report is an ordered one, at the contract's fallback.
    // Treating a mangled sort as "no ordering" would make a stale link render a
    // different report from the one it names.
    expect(reportOrderingRequested({ sort: "sideways" })).toBe(true);
  });

  it("ignores parameters that are not the ordering", () => {
    // Nothing else in the address may turn a resting report into an ordered
    // one — and in particular nothing naming a tenant, which the contract
    // strips anyway (§14, §22.1).
    expect(reportOrderingRequested({ barangayId: "x", municipalityId: "y" })).toBe(
      false,
    );
  });

  it("leaves the age groups in age order for a reader who ordered nothing", () => {
    // Figures that actually differ, so the two orders below are two orders: a
    // tie would make the stable sort answer the declared order anyway and the
    // contrast would prove nothing.
    const counts = { MINOR: 3, ADULT: 9, SENIOR: 2 };
    const rows = breakdownRows(AGE_GROUPS, counts, AGE_GROUP_PLURAL_LABELS);

    // What the page renders when `reportOrderingRequested` is false: the tuple,
    // untouched. Sorting by `total desc` here would answer Adults, Minors,
    // Senior citizens — count order in a report called "by age group".
    expect(rows.map((row) => row.value)).toEqual(["MINOR", "ADULT", "SENIOR"]);

    // And what it renders once a header has been clicked, for contrast.
    expect(
      orderedReportRows(rows, reportQuery.parse({ sort: "total", direction: "desc" })).map(
        (row) => row.value,
      ),
    ).toEqual(["ADULT", "MINOR", "SENIOR"]);
  });
});
