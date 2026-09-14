import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import {
  RESIDENT_STATUSES_OUT_OF_CIRCULATION,
  RESIDENT_STATUS_ACTIVE,
  residentActive,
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

/**
 * Every index that is partial on this predicate — #81's, as #91 left it,
 * #124's beside it (§48's age-group card) and #125's pair (§49's sex and
 * civil-status cards).
 *
 * A list rather than the one index, because the property each of them depends
 * on is the same property and there is nothing about a second one that makes
 * it safer: all four are index-*only* scans only while PostgreSQL can prove
 * the index's `WHERE` from the query's own clauses, and a predicate changed in
 * `residentInCirculation` without a migration costs all four of them that at
 * once.
 *
 * **An index added to the schema and not to this list is uncovered in the
 * gate**, which is the whole reason the list is here rather than derived: the
 * plans themselves are only read by `pnpm test:scale`, which is deliberately
 * outside the pull-request gate (`tests/unit/scale-suite-boundary.test.ts`).
 */
const IN_CIRCULATION_INDEXES = [
  "residents_municipality_id_barangay_id_in_circulation_idx",
  "residents_municipality_id_date_of_birth_in_circulation_idx",
  "residents_scoped_sex_in_circulation_idx",
  "residents_scoped_civil_status_in_circulation_idx",
] as const;

/**
 * The index §44's stricter test is partial on — `residentActive`'s, not
 * `residentInCirculation`'s (#121, #125).
 *
 * Kept as its own list because it is a *different* fragment with the same
 * property, and folding the two together would let a predicate be checked
 * against the wrong index's `WHERE` and still pass. That separation only means
 * anything because `indexCreations` matches one *statement* — the two
 * predicates share a migration file, so a check against the file would find
 * either of them whichever index it named.
 */
const ACTIVE_INDEXES = [
  "residents_municipality_id_id_barangay_id_active_idx",
] as const;

/** Every committed migration, as text. */
function migrations(): string[] {
  const folder = join(process.cwd(), "src/db/migrations");

  return readdirSync(folder)
    .filter((entry) => entry.endsWith(".sql"))
    .map((entry) => readFileSync(join(folder, entry), "utf8"));
}

/**
 * Every `CREATE INDEX` for one index, as **its own statement** rather than as
 * the file it lives in.
 *
 * The slice is the assertion's whole value and is not tidiness. `0022` creates
 * three indexes and two different predicates in one file, so a check written
 * against the file text passes on a *sibling* statement's `WHERE`: an index
 * from `IN_CIRCULATION_INDEXES` regenerated as `ACTIVE` would still find
 * `not in ('MERGED')` a few lines above it and be called correct. Splitting
 * the two lists below is only meaningful while each one is matched against the
 * statement it names.
 *
 * From the name to the first `;`, because that is where a statement ends here
 * — a predicate holds no semicolon, and `--> statement-breakpoint` follows
 * rather than precedes it. Found by what it creates rather than by filename,
 * because the file is named by the ticket that wrote it and the next change to
 * this index will be named after its own; a rename would otherwise turn every
 * assertion here into a missing-file error that says nothing about a predicate.
 */
function indexCreations(index: string): string[] {
  return migrations().flatMap((migration) => {
    const creation = migration.indexOf(`CREATE INDEX "${index}"`);

    if (creation === -1) return [];

    const end = migration.indexOf(";", creation);

    return [migration.slice(creation, end === -1 ? undefined : end)];
  });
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

  it("renders §44's stricter test as a literal too", () => {
    const query = dialect.sqlToQuery(residentActive(residents.status));

    /*
      `pairInCirculation` in `src/modules/duplicates/repository.ts` composes
      this, and `residents_municipality_id_id_barangay_id_active_idx` is
      partial on it — so it needs exactly what the fragment above needs, for
      exactly the reason above. It was written as `eq(status, "ACTIVE")` until
      #125, which renders `$1`: a `Param` the implication proof cannot match
      against the index's `Const`. That worked only because PostgreSQL folds a
      custom plan's parameters back into constants, which is a property of when
      a statement is planned rather than of the statement.
    */
    expect(query.params).toEqual([]);
    expect(query.sql).toContain(`'${RESIDENT_STATUS_ACTIVE}'`);
    expect(query.sql).not.toContain("$1");
  });

  it.each(ACTIVE_INDEXES)("is the same predicate %s is partial on", (index) => {
    const { sql: fragment } = dialect.sqlToQuery(residentActive(residents.status));
    const creations = indexCreations(index);

    expect(creations).toHaveLength(1);
    expect(creations[0]).toContain(fragment);

    /*
      And *not* the registry's weaker exclusion, which is the mistake this
      index is one `WHERE` away from: it would still be usable for §44's pairs
      and would stop being index-only, because `status` would then have to be
      rechecked against a column the index does not carry (#91, #125).
    */
    expect(creations[0]).not.toContain(
      dialect.sqlToQuery(residentInCirculation(residents.status)).sql,
    );
  });

  it.each(IN_CIRCULATION_INDEXES)(
    "is the same predicate %s is partial on",
    (index) => {
    const { sql: fragment } = dialect.sqlToQuery(
      residentInCirculation(residents.status),
    );
    const creations = indexCreations(index);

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
    },
  );
});
