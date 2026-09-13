import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { countResidentsByAgeGroup } from "@/modules/dashboard";
import {
  AGE_GROUPS,
  birthDateRangeForAgeGroup,
  type AgeGroup,
  type ResidentClassificationBasis,
} from "@/modules/residents/classification";

/**
 * Ticket #117 (PRD §40, §48, §82; ADR-0020, CODING_STANDARDS 4.7): the
 * *statement* §48's age-group figures are counted by.
 *
 * Two of the ticket's criteria are about the query rather than the answer, and
 * neither is visible to a suite that only reads numbers back:
 *
 * - **"The thresholds are resolved once per request and compiled into the
 *   query rather than applied per row."** The aggregate takes a basis and
 *   reaches no settings of its own — so the boundaries that end up in the SQL
 *   have to be the ones the caller handed in, and a second basis has to produce
 *   a second statement. Asserted by compiling the query and reading its
 *   parameters.
 * - **"The buckets are expressed as date-of-birth ranges."** Comparisons
 *   against the bare column, never `age(date_of_birth)` or an `extract` — which
 *   is what keeps §83's `(municipality_id, date_of_birth)` able to serve them
 *   (#80, #124) and what keeps §40 out of the database.
 *
 * No database: the client is a stub that records what it was asked for, which
 * is also how "one statement, not three" and "no query per row" are asserted
 * (CODING_STANDARDS 8.1). What the *counts* are is
 * `tests/integration/dashboard-age-groups.test.ts`'s claim, over real rows.
 */

const dialect = new PgDialect();

const SAN_ROQUE = "0192f0e1-4c2a-7f3b-8a11-000000000001";

const context: ScopedRequestContext = {
  municipalityId: SAN_ROQUE,
  clerkUserId: "user_2clerk",
  organizationId: "org_2sanroque",
  actorId: null,
  actorRole: "org:municipal_employee",
  permissions: ["org:report:read"],
  scope: { kind: "MUNICIPALITY" },
  correlationId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  ipAddress: null,
  userAgent: null,
};

const basis = (
  minorMaxAge: number,
  seniorMinAge: number,
  asOf: string,
): ResidentClassificationBasis => ({ thresholds: { minorMaxAge, seniorMinAge }, asOf });

type Recorded = {
  /** How many statements the aggregate issued. One is the claim. */
  statements: number;
  fields: Record<AgeGroup, SQL>;
};

/**
 * A client that answers one row and remembers what it was asked.
 *
 * Shaped to the exact chain the aggregate uses, so a rewrite that started
 * fetching rows and reducing them in this process fails to compile against it
 * rather than quietly passing (CODING_STANDARDS 4.7).
 */
function recordingDb(recorded: Recorded): SchemaDatabase {
  return {
    select(fields: Record<AgeGroup, SQL>) {
      recorded.statements += 1;
      recorded.fields = fields;

      return {
        from: () => ({
          where: () => Promise.resolve([{ MINOR: 1, ADULT: 2, SENIOR: 3 }]),
        }),
      };
    },
  } as unknown as SchemaDatabase;
}

async function compile(
  given: ResidentClassificationBasis,
): Promise<{ recorded: Recorded; sql: Record<AgeGroup, { sql: string; params: unknown[] }> }> {
  const recorded: Recorded = { statements: 0, fields: {} as Record<AgeGroup, SQL> };

  await countResidentsByAgeGroup(context, recordingDb(recorded), given);

  const compiled = {} as Record<AgeGroup, { sql: string; params: unknown[] }>;

  for (const ageGroup of AGE_GROUPS) {
    const { sql, params } = dialect.sqlToQuery(recorded.fields[ageGroup]);

    compiled[ageGroup] = { sql, params: [...params] };
  }

  return { recorded, sql: compiled };
}

describe("the thresholds are compiled into the query", () => {
  it("puts the basis's own boundaries in as parameters", async () => {
    const given = basis(17, 60, "2026-09-14");
    const { sql } = await compile(given);

    for (const ageGroup of AGE_GROUPS) {
      const range = birthDateRangeForAgeGroup(ageGroup, given.thresholds, given.asOf);

      // The dates the pure module derived, and nothing else: the aggregate
      // computed no boundary of its own and read no threshold of its own
      // (ADR-0020).
      expect(sql[ageGroup].params, ageGroup).toEqual(
        [range.from, range.to].filter((end) => end !== null),
      );
    }
  });

  it("compiles a different statement for a different basis", async () => {
    const day = "2026-09-14";
    const strict = await compile(basis(17, 60, day));
    const generous = await compile(basis(21, 70, day));

    // The whole of "changing a threshold changes the figures on the next read",
    // stated where it happens: the next read compiles the new numbers in. If
    // the aggregate had resolved or cached a basis of its own, these would be
    // the same statement.
    for (const ageGroup of AGE_GROUPS) {
      expect(strict.sql[ageGroup].params, ageGroup).not.toEqual(
        generous.sql[ageGroup].params,
      );
    }
  });

  it("compiles a different statement on a different day", async () => {
    // §40 is read against a calendar day as well as a pair of thresholds, and
    // the basis carries both. A resident has a birthday whether or not an
    // administrator touches a setting.
    const today = await compile(basis(17, 60, "2026-09-14"));
    const tomorrow = await compile(basis(17, 60, "2026-09-15"));

    expect(today.sql.SENIOR.params).not.toEqual(tomorrow.sql.SENIOR.params);
  });
});

describe("the buckets are ranges over the column", () => {
  it("compares the bare date_of_birth and never a function of it", async () => {
    const { sql } = await compile(basis(17, 60, "2026-09-14"));

    for (const ageGroup of AGE_GROUPS) {
      const statement = sql[ageGroup].sql;

      expect(statement, ageGroup).toContain('"date_of_birth"');
      expect(statement, ageGroup).toMatch(/"date_of_birth"\s*[<>]=/);

      /*
        The reason the groups are ranges at all. Any of these would be
        unindexable against §83's `(municipality_id, date_of_birth)` and would
        put §40's arithmetic in the database beside the pure module's — which is
        what #124 reads a query plan to rule out.
      */
      for (const wrapped of ["age(", "extract(", "date_part", "::interval"]) {
        expect(statement.toLowerCase(), `${ageGroup}/${wrapped}`).not.toContain(wrapped);
      }
    }
  });

  it("leaves the open end of a group open", async () => {
    const { sql } = await compile(basis(17, 60, "2026-09-14"));

    // The minors have no earliest date of birth — a resident registered today
    // is one — and the senior citizens no latest. One comparison each, and the
    // adults bounded at both ends.
    expect(sql.MINOR.params).toHaveLength(1);
    expect(sql.SENIOR.params).toHaveLength(1);
    expect(sql.ADULT.params).toHaveLength(2);
  });
});

describe("the counting is the database's", () => {
  it("asks one statement for all three figures", async () => {
    const { recorded } = await compile(basis(17, 60, "2026-09-14"));

    /*
      One, and the number matters. Three statements would be three snapshots,
      and a registration landing between them would leave the figures summing to
      a total that never existed — which is the criterion "the three figures sum
      to the total-residents figure" quietly failing under load.
    */
    expect(recorded.statements).toBe(1);
  });

  it("counts in SQL rather than classifying rows here", async () => {
    const { sql } = await compile(basis(17, 60, "2026-09-14"));

    // Conditional aggregates over one pass. Nothing selects a resident, so
    // there is no page of rows for this process to sort into buckets (§82,
    // CODING_STANDARDS 4.7).
    for (const ageGroup of AGE_GROUPS) {
      expect(sql[ageGroup].sql.toLowerCase(), ageGroup).toContain("count(*) filter");
    }
  });
});
