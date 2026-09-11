import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import {
  RESIDENT_STATUSES_OUT_OF_CIRCULATION,
  residentInCirculation,
  residentStatus,
  residents,
} from "@/db/schema";

/**
 * **§44's merged records, and the one fragment that keeps them out** (#91, PRD
 * §44, §47, §50; #80, #81).
 *
 * The exclusion itself is asserted where it is observable —
 * `tests/integration/resident-list.test.ts` reads the registry through the
 * route and does not find a merged resident in any of its four answers, and
 * `pnpm test:scale` reads the plan. What is left over is the part neither of
 * those can see, and it is the part this change is actually about: the
 * *shape* of the fragment.
 *
 * `residents_municipality_id_barangay_id_in_circulation_idx` is partial on this
 * predicate, and #81's index-only count survives only while PostgreSQL can
 * prove that predicate from the query's own clauses. The proof needs two things
 * that no behavioural test fails on when they are lost: the index's `WHERE` and
 * the query's lifecycle clause must be the same predicate, and the statuses in
 * it must be `Const` nodes rather than bound parameters — nothing can imply a
 * predicate over a value the planner does not have. Lose either and the count
 * goes back to the sequential scan #80 found, while every row it answers with
 * is still the right row.
 *
 * So this file asserts the fragment's text, and it is a unit test on purpose:
 * it needs no database, so it runs in the pull-request gate, which
 * `pnpm test:scale` does not (`tests/unit/scale-suite-boundary.test.ts`).
 */

/** Drizzle's own renderer, which is what actually decides whether a value
 * arrives as a literal or as a parameter. */
const dialect = new PgDialect();

/** The index §50's list total is answered from — #81's, as #91 left it. */
const LIST_TOTAL_INDEX = "residents_municipality_id_barangay_id_in_circulation_idx";

/** Every committed migration, as text. */
function migrations(): string[] {
  const folder = join(process.cwd(), "src/db/migrations");

  return readdirSync(folder)
    .filter((entry) => entry.endsWith(".sql"))
    .map((entry) => readFileSync(join(folder, entry), "utf8"));
}

describe("the registry's circulating states (§44, §47)", () => {
  it("derives the exclusion from the status column's own closed set", () => {
    // Today's answer, stated so that a future state classified as
    // out-of-circulation is a deliberate edit here rather than a silent one.
    expect(RESIDENT_STATUSES_OUT_OF_CIRCULATION).toEqual(["MERGED"]);

    // Derived and not listed: every excluded state is one the column holds. The
    // compile-time half of this — that every state the *column* holds has been
    // classified — is `satisfies Record<ResidentStatus, boolean>` in
    // `src/db/schema/residents.ts`, and a fourth value in the enum does not
    // build without it.
    for (const status of RESIDENT_STATUSES_OUT_OF_CIRCULATION) {
      expect(residentStatus.enumValues).toContain(status);
    }
  });

  it("renders the statuses as literals rather than as bound parameters", () => {
    const query = dialect.sqlToQuery(residentInCirculation(residents.status));

    /*
      The whole point. A `$1` here would be a `Param` in the parse tree, the
      planner could not match it against the index's `Const`, the index would
      stop being usable for this count and the sequential scan would be back —
      with every other test in this repository still passing. The values are
      this module's own enum members, so there is no caller input to escape.
    */
    expect(query.params).toEqual([]);
    expect(query.sql).toContain("'MERGED'");
    expect(query.sql).not.toContain("$1");
  });

  it("is the same predicate the list total's index is partial on", () => {
    const { sql: fragment } = dialect.sqlToQuery(
      residentInCirculation(residents.status),
    );
    /*
      Found by what it creates rather than by filename, because the file is
      named by the ticket that wrote it and the next change to this index will
      be named after its own. A rename would otherwise turn this assertion into
      a missing-file error that says nothing about the predicate.
    */
    const creations = migrations().filter((migration) =>
      migration.includes(`CREATE INDEX "${LIST_TOTAL_INDEX}"`),
    );

    /*
      Read off the committed migrations rather than off the schema file, because
      the index the planner matches against is the one the database has. The
      schema declaration and the migration are generated from each other, so
      this catches the case the generation cannot: a predicate changed in
      `residentInCirculation` without a migration to move the index with it.
      `tests/integration/resident-registration.test.ts` is the other half — it
      reads `pg_indexes` and so also catches a migration that was never applied.
    */
    expect(creations).toHaveLength(1);
    expect(creations[0]).toContain(fragment);
  });
});
