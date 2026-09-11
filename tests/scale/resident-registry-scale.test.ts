import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  auditLogs,
  barangays,
  featureFlags,
  municipalities,
  residentCodeCounters,
  residents,
  systemSettings,
} from "@/db/schema";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";

import {
  explain,
  indexesUsed,
  scansOf,
  statementsDuring,
  type QueryPlan,
} from "./helpers/query-plan";
import {
  populateRegistry,
  SCALE_AS_OF,
  SCALE_RESIDENT_COUNT,
} from "./helpers/registry-population";

/**
 * **§83's last line, carried out** (#80, PRD §82, §83): "final indexing should
 * be validated with production-like data and PostgreSQL query plans".
 *
 * Every slice of Phase 6 pushed its work into SQL and said so in a comment —
 * #77 paged and ordered in the database, #78 put §51's search behind two GIN
 * indexes, #79 made every filter a bare column against a bound parameter so
 * §83's composites could serve it. Not one of them demonstrated that the
 * *planner* agreed. Seven rows are a sequential scan whatever the indexes say,
 * so nothing in the integration suite could have.
 *
 * This is the demonstration, and its three claims are:
 *
 * 1. **The plans name the indexes.** Asserted by index name and not by the
 *    absence of `Seq Scan`, because "no sequential scan" is also true of a
 *    plan that found the rows through the wrong index, and of one that sorted
 *    the whole tenant in memory.
 * 2. **The queries are the repository's own.** Every statement explained below
 *    was read off `pg`'s entry point during a real `listResidents` call
 *    (`./helpers/query-plan.ts`), so a plan here cannot be a plan for a query
 *    written to look good.
 * 3. **The figures are recorded.** Each measurement carries its budget into
 *    the assertion and its measured value into the report printed at the end,
 *    so a regression says by how much rather than only that it happened.
 *
 * **It runs deliberately** — `pnpm test:scale`, its own Vitest project, absent
 * from `pnpm test:run` and from both workflows. Ten thousand rows do not
 * belong in the gate's service container, and
 * `tests/unit/scale-suite-boundary.test.ts` is what keeps them out of it.
 * `docs/runbooks/scale-proof.md` is how to run it and what the findings were.
 *
 * **Nothing here changes a query.** Two findings came out of writing it — the
 * unfiltered total is a sequential scan of the whole table, and a bulk load
 * silently costs the trigram indexes their place in the plan — and both are
 * *recorded* rather than fixed. An index is a change to the slice that owns
 * it; the runbook has both in full.
 */

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { listResidents } = await import("@/modules/residents");

/**
 * §82's ceiling, in milliseconds — the absolute figure no statement and no
 * call may exceed however fast the machine is.
 *
 * §82 asks for "tens of thousands" and "hundreds of thousands" of residents
 * and names no number, so a number has to be chosen and defended here. These
 * are it, and on their own they are far too loose to catch anything: every
 * statement measured below runs in single-digit milliseconds, so a fiftyfold
 * regression would pass `DATABASE_MS` untouched. `OBSERVED` beneath them is
 * what makes the budget bite; these two are the floor under it.
 *
 * Two figures rather than one, because they answer different questions.
 * `DATABASE_MS` is `EXPLAIN (ANALYZE)`'s own `Execution Time` for one
 * statement — the database's share alone, with the driver, the pool and
 * drizzle excluded, and the figure a plan change moves. `CALL_MS` is the wall
 * clock of the whole `listResidents` call, which is both statements (they run
 * concurrently), the driver and the row mapping — what a page actually waits
 * for, and the noisier of the two.
 */
const DATABASE_MS = 50;
const CALL_MS = 250;

/**
 * **What this ticket measured, written down** — the figures every later run is
 * compared against (#80).
 *
 * The acceptance criterion is that "a regression says by how much", and a
 * budget alone cannot: 0.4 ms against 50 ms is not a measurement, it is a
 * hundredfold of headroom in which a plan can quietly degrade forever. So the
 * numbers below are the ones actually observed — the worst of several runs on
 * a local Postgres 16 container at 15,000 rows, taken from `EXPLAIN
 * (ANALYZE)`'s own `Execution Time` — and the budget each statement is held to
 * is derived from *them*.
 *
 * They are figures from one machine and are treated as such:
 * `REGRESSION_FACTOR` is an order of magnitude, not a percentage, because what
 * this suite is for is a plan that changed. The search losing its GIN indexes
 * was measured at six times its plan; a slower laptop is not.
 * `JITTER_FLOOR_MS` keeps the sub-millisecond statements from being held to a
 * sub-millisecond budget, where scheduling noise is most of the figure.
 *
 * Moving one of these is a deliberate act with a reason attached: either the
 * query changed and this is the new normal, or it did not and the number is
 * being raised to make a failure go away.
 */
const OBSERVED = {
  "the list": { rows: 0.4, total: 1.9, call: 2.2 },
  "a search": { rows: 4.6, total: 4.2, call: 5.2 },
  "a filtered page": { rows: 0.2, total: 0.5, call: 0.9 },
} as const;

const REGRESSION_FACTOR = 10;
const JITTER_FLOOR_MS = 5;

/** The budget one statement is held to: an order of magnitude above what it
 * was measured at, never below the noise floor, and never above §82's own
 * ceiling. */
function budgetFor(observedMs: number, ceilingMs: number): number {
  return Math.min(
    Math.max(observedMs * REGRESSION_FACTOR, JITTER_FLOOR_MS),
    ceilingMs,
  );
}

/**
 * How many times each measurement is taken, and how many of those are thrown
 * away.
 *
 * The median of the kept runs, not the mean: one scheduler hiccup should not
 * decide whether the registry is within budget, and a median of nine is stable
 * enough to compare between runs while costing under a second.
 */
const WARMUPS = 3;
const SAMPLES = 9;

/** §40's thresholds and the day to read them against — the population's own
 * day, imported rather than restated, because the age-group filter measured
 * below is a range of dates of birth computed from it and the dates of birth
 * were drawn back from it (see `SCALE_AS_OF`). */
const BASIS = {
  thresholds: { minorMaxAge: 17, seniorMinAge: 60 },
  asOf: SCALE_AS_OF,
} as const;

/**
 * A second municipality's residents, which the tenant must never see.
 *
 * Half the size of the tenant's own population and not a token handful,
 * because its job is to make `WHERE municipality_id = $1` a predicate that
 * *removes* something. In a table where every row belongs to the tenant, a
 * query that had quietly stopped applying the tenant predicate would return
 * the same rows, take the same time and produce the same plan (§15, §61,
 * CODING_STANDARDS 1.2). It is also what makes the first finding in
 * `docs/runbooks/scale-proof.md` visible: the sequential scan that counts the
 * tenant's residents reads these rows too.
 */
const OTHER_MUNICIPALITY_RESIDENT_COUNT = 5_000;

const READ = "org:resident:read";
/** §51's mobile-number path is a permission (`mobileNumberSearchable`). Held
 * here so the search measured is the whole search rather than the half a
 * reader without it gets. */
const CONTACT = "org:resident:contact:read";

let municipalityId = "";
let barangayIds: string[] = [];
let context: ScopedRequestContext;

/** One measured query: the plan of each of its two statements, what it
 * matched, and how long the call took. */
type Measurement = {
  readonly label: MeasuredQuery;
  readonly rows: QueryPlan;
  readonly total: QueryPlan;
  readonly callMs: number;
  readonly matched: number;
};

/**
 * Every measurement, taken once in `beforeAll` and read by name.
 *
 * Once, because measuring is the expensive part — twelve `EXPLAIN (ANALYZE)`
 * runs and thirty-six timed calls — and because a measurement taken inside one
 * `it` and read by another is a test that depends on its sibling having run.
 * Vitest will happily run `-t "budget"` on its own, and a suite that fails
 * there with "cannot read properties of undefined" is a suite reporting the
 * wrong thing.
 */
const measurements = new Map<MeasuredQuery, Measurement>();

/** The three queries #80 names, and the keys everything below is indexed by. */
type MeasuredQuery = keyof typeof OBSERVED;

function measured(query: MeasuredQuery): Measurement {
  const measurement = measurements.get(query);

  if (measurement === undefined) {
    throw new Error(`${query} was not measured`);
  }

  return measurement;
}

type ListQuery = Parameters<typeof listResidents>[2];

const FIRST_PAGE = {
  limit: 20,
  offset: 0,
  sort: "name",
  direction: "asc",
} as const satisfies Partial<ListQuery>;

/**
 * §51's term: a surname the population holds in quantity, which is also two
 * words that could be an address.
 *
 * "dela cruz" is a name, and "Cruz" is not one of the streets — so the name
 * branch matches hundreds of rows and the address branch matches none. Both
 * still have to be *asked*, which is what makes this a measurement of the
 * `BitmapOr` rather than of one GIN index: an `or` whose second branch had no
 * index would be the whole tenant scanned however good the first one is (#78).
 */
const SEARCH_TERM = "dela cruz";

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);

  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * One query, driven through the repository, explained and timed.
 *
 * The order matters and is the reason this is one function rather than three
 * steps at each call site. The statements are captured from a real call, so
 * they are the repository's; they are explained with their parameters bound,
 * so the plan is the plan for those values; and only then is the call timed
 * repeatedly, so the timing is of a warm plan rather than of the first parse.
 */
async function measure(label: MeasuredQuery, query: ListQuery): Promise<void> {
  const { result, statements } = await statementsDuring(db, () =>
    listResidents(context, db, query, BASIS),
  );

  const overResidents = statements.filter((statement) =>
    statement.text.includes('from "residents"'),
  );
  /*
    The page of rows and the total, told apart by what they select rather than
    by the order they were sent in: they are issued concurrently
    (`Promise.all` in `listResidents`), so nothing guarantees which the driver
    saw first.
  */
  const rows = overResidents.find((statement) =>
    statement.text.includes('"resident_code"'),
  );
  const total = overResidents.find((statement) =>
    statement.text.includes("count("),
  );

  expect(rows, `${label}: no page-of-rows statement was sent`).toBeDefined();
  expect(total, `${label}: no total statement was sent`).toBeDefined();

  const samples: number[] = [];

  for (let run = 0; run < WARMUPS + SAMPLES; run += 1) {
    const started = performance.now();

    await listResidents(context, db, query, BASIS);

    if (run >= WARMUPS) {
      samples.push(performance.now() - started);
    }
  }

  measurements.set(label, {
    label,
    rows: await explain(db, rows!),
    total: await explain(db, total!),
    callMs: median(samples),
    matched: result.total,
  });
}

/** A failure worth reading: the claim, then the plan PostgreSQL printed. */
function withPlan(claim: string, plan: QueryPlan): string {
  return `${claim}\n\n${plan.text}`;
}

/**
 * §82's budget for one query, as three assertions over the figures #80
 * recorded for it.
 *
 * One function rather than the same twelve lines under each of the three
 * queries: what differs between them is the recorded figure and nothing else,
 * and three copies would be three places to forget when a budget moves. Each
 * message carries the measured value, the budget and what the budget was
 * derived from, so a failure says by how much and against what.
 */
function expectWithinBudget(query: MeasuredQuery): void {
  const measurement = measured(query);
  const observed = OBSERVED[query];
  const check = (
    what: string,
    actualMs: number,
    observedMs: number,
    ceilingMs: number,
  ) => {
    const budget = budgetFor(observedMs, ceilingMs);

    expect(
      actualMs,
      `${query}: ${what} took ${actualMs.toFixed(2)} ms against a budget of ${budget.toFixed(2)} ms ` +
        `(#80 measured ${observedMs} ms; the budget is ${REGRESSION_FACTOR}x that, capped at §82's ${ceilingMs} ms)`,
    ).toBeLessThan(budget);
  };

  check("the page of rows", measurement.rows.executionMs, observed.rows, DATABASE_MS);
  check("the total", measurement.total.executionMs, observed.total, DATABASE_MS);
  check("the whole call", measurement.callMs, observed.call, CALL_MS);
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters} cascade`,
  );
  await seed(db);

  const [tenant, other] = DEMO_MUNICIPALITIES;
  const idOf = async (psgcCode: string) => {
    const [row] = await db
      .select({ id: municipalities.id })
      .from(municipalities)
      .where(eq(municipalities.psgcCode, psgcCode));

    return row!.id;
  };
  const barangaysOf = async (id: string) =>
    (
      await db
        .select({ id: barangays.id })
        .from(barangays)
        .where(eq(barangays.municipalityId, id))
    ).map((row) => row.id);

  municipalityId = await idOf(tenant!.municipality.psgcCode);
  barangayIds = await barangaysOf(municipalityId);

  const otherId = await idOf(other!.municipality.psgcCode);

  await populateRegistry(db, {
    municipalityId,
    barangayIds,
    count: SCALE_RESIDENT_COUNT,
  });
  await populateRegistry(db, {
    municipalityId: otherId,
    barangayIds: await barangaysOf(otherId),
    count: OTHER_MUNICIPALITY_RESIDENT_COUNT,
    seed: 0xf0117,
  });

  /**
   * A municipal employee's context, built directly rather than resolved from a
   * request, as `tests/integration/tenant-isolation.test.ts` builds one.
   *
   * The subject here is the query the repository sends, and the pipeline that
   * would resolve this context is exercised at the route seam by
   * `tests/integration/resident-list.test.ts` with Clerk faked. Driving ten
   * thousand rows through a faked session as well would measure the fake.
   *
   * Municipality-wide, which is the wider of the two scopes and therefore the
   * one whose plans are worth measuring: a barangay actor's reads are narrowed
   * to a quarter of these rows by `actorScoped` before any filter runs.
   */
  context = {
    municipalityId,
    clerkUserId: "user_2scale",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: "org:municipal_employee",
    permissions: [READ, CONTACT],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "0192f0c9-0000-7000-8000-00000000080a",
    ipAddress: null,
    userAgent: null,
  };

  /*
    The three queries #80 names, measured once. Each `it` below reads its own
    measurement by name, so no test depends on another having run and a single
    `-t` run reports what it claims to.
  */
  await measure("the list", { ...FIRST_PAGE });
  await measure("a search", { ...FIRST_PAGE, q: SEARCH_TERM });
  await measure("a filtered page", {
    ...FIRST_PAGE,
    barangayId: barangayIds[1],
    ageGroup: "SENIOR",
    sex: "FEMALE",
    status: "ACTIVE",
  });
}, 300_000);

afterAll(async () => {
  if (measurements.size > 0) {
    /*
      The figures, printed. The assertions already carry each budget, so this
      is not how a regression is caught — it is how the run is *read*: six
      plans and their execution times, next to each other, is what tells
      somebody changing an index whether they moved anything.
    */
    console.info(
      [
        "",
        `registry scale proof — ${SCALE_RESIDENT_COUNT} residents in the tenant, ${OTHER_MUNICIPALITY_RESIDENT_COUNT} outside it`,
        ...[...measurements.values()].flatMap((measurement) => [
          `  ${measurement.label} — ${measurement.matched} matched, ${measurement.callMs.toFixed(2)} ms per call (#80 measured ${OBSERVED[measurement.label].call})`,
          `    rows   ${measurement.rows.executionMs.toFixed(2)} ms (#80 measured ${OBSERVED[measurement.label].rows})  ${indexesUsed(measurement.rows).join(", ") || "no index"}`,
          `    total  ${measurement.total.executionMs.toFixed(2)} ms (#80 measured ${OBSERVED[measurement.label].total})  ${indexesUsed(measurement.total).join(", ") || "no index"}`,
        ]),
      ].join("\n"),
    );
  }

  await closeClient(db);
});

describe("the population the plans are measured against (§83)", () => {
  it("is ten thousand residents across several barangays of one municipality", async () => {
    const [counted] = (
      await db.execute(
        sql`select count(*)::int as tenant from ${residents} where ${residents.municipalityId} = ${municipalityId}`,
      )
    ).rows as { tenant: number }[];

    expect(counted!.tenant).toBe(SCALE_RESIDENT_COUNT);
    expect(barangayIds.length).toBeGreaterThanOrEqual(3);
  });

  it("is varied enough for the trigram index to discriminate on", async () => {
    /*
      The criterion #80 names: ten thousand near-copies would leave
      `residents_normalized_name_trgm_idx` a single distinct value to index,
      and a search that matched everything would be indistinguishable from the
      sequential scan this suite exists to catch. Well over half the names
      distinct is the population being a registry rather than a repetition.
    */
    const [variety] = (
      await db.execute(
        sql`select count(distinct ${residents.normalizedName})::int as names,
                   count(distinct ${residents.dateOfBirth})::int as birthdays,
                   count(distinct ${residents.barangayId})::int as barangays
              from ${residents}
             where ${residents.municipalityId} = ${municipalityId}`,
      )
    ).rows as { names: number; birthdays: number; barangays: number }[];

    expect(variety!.names).toBeGreaterThan(SCALE_RESIDENT_COUNT / 2);
    expect(variety!.birthdays).toBeGreaterThan(SCALE_RESIDENT_COUNT / 2);
    expect(variety!.barangays).toBe(barangayIds.length);
  });

  it("holds residents the tenant predicate has to exclude", async () => {
    const [counted] = (
      await db.execute(sql`select count(*)::int as all_rows from ${residents}`)
    ).rows as { all_rows: number }[];

    expect(counted!.all_rows).toBe(SCALE_RESIDENT_COUNT + OTHER_MUNICIPALITY_RESIDENT_COUNT);
  });
});

describe("the list: one page of the registry (§50, §82)", () => {
  it("reaches the page through §83's last_name index, and the total does not", () => {
    const list = measured("the list");

    // Every active resident of the tenant, and none of the other municipality's.
    expect(list.matched).toBeGreaterThan(SCALE_RESIDENT_COUNT * 0.9);
    expect(list.matched).toBeLessThan(SCALE_RESIDENT_COUNT);

    /*
      §83 asks for an index on `last_name` on its own, and this is what it is
      for. The page is `ORDER BY last_name, first_name, id LIMIT 20`, so
      walking the index in order and stopping after twenty matching rows beats
      matching every row and sorting them — and the plan says so by name.
    */
    expect(
      indexesUsed(list.rows),
      withPlan("the page of rows must reach §83's last_name index", list.rows),
    ).toContain("residents_last_name_idx");
    expect(
      scansOf(list.rows, "residents"),
      withPlan("the page of rows must not scan the registry", list.rows),
    ).not.toContain("Seq Scan");
  });

  /**
   * **#80's finding, pinned rather than fixed.**
   *
   * The total over an unfiltered list is a sequential scan of the whole
   * `residents` table — not of the tenant's slice of it — and no index §83
   * names avoids it: `residents_municipality_id_status_idx` can find the
   * tenant's rows by its leading column, but `deleted_at` is not in it, so
   * every one of them needs a heap visit and the planner is right to read the
   * table instead. An index-only scan is impossible for the same reason.
   *
   * Its own test, and asserted *positively*, so that the finding cannot
   * quietly stop being true in either direction. An index that fixed it fails
   * here, which is the signal to update this proof and the runbook — rather
   * than discovering months later that nobody measured it again — and this is
   * the one assertion in the file whose failure is *good* news, which is why
   * it is not buried in the test above. `docs/runbooks/scale-proof.md` has the
   * two ways out and why neither is #80's to take.
   */
  it("counts the registry with a sequential scan, which is #80's finding", () => {
    const list = measured("the list");

    expect(
      scansOf(list.total, "residents"),
      withPlan(
        "the unfiltered total is #80's finding: a sequential scan of the whole table. " +
          "If this now reaches an index the finding is fixed — update " +
          "docs/runbooks/scale-proof.md and this assertion.",
        list.total,
      ),
    ).toContain("Seq Scan");
  });

  it("stays within §82's budget", () => {
    expectWithinBudget("the list");
  });
});

describe("a search: §51's one box (§51, §82)", () => {
  it("reaches both pg_trgm GIN indexes, on the rows and on the total", () => {
    const search = measured("a search");

    // A search, not a list: it matched a small fraction of the registry.
    expect(search.matched).toBeGreaterThan(0);
    expect(search.matched).toBeLessThan(SCALE_RESIDENT_COUNT / 10);

    for (const plan of [search.rows, search.total]) {
      const indexes = indexesUsed(plan);

      expect(
        indexes,
        withPlan("§51's name search must reach ADR-0007's trigram index", plan),
      ).toContain("residents_normalized_name_trgm_idx");
      /*
        #78's claim, measured: the address branch is index-backed too. If it
        were not, this plan would be a sequential scan of the tenant whatever
        the name index did, because an `or` is only as good as its worst
        branch.
      */
      expect(
        indexes,
        withPlan("§51's address branch must reach its own trigram index", plan),
      ).toContain("residents_address_trgm_idx");
      expect(
        plan.nodes.map((node) => node.nodeType),
        withPlan("the two branches must be combined in the index, not in a scan", plan),
      ).toContain("BitmapOr");
      expect(
        scansOf(plan, "residents"),
        withPlan("§51's search must not scan the registry", plan),
      ).not.toContain("Seq Scan");
    }
  });

  it("stays within §82's budget", () => {
    expectWithinBudget("a search");
  });
});

describe("a filtered page: §52's filters together (§52, §82)", () => {
  it("reaches §83's composite tenant index, and no filter costs a scan", () => {
    const filtered = measured("a filtered page");

    expect(filtered.matched).toBeGreaterThan(0);
    expect(filtered.matched).toBeLessThan(SCALE_RESIDENT_COUNT / 10);

    /*
      §83's `(municipality_id, barangay_id)`, by name. It serves the total,
      where the whole filtered set has to be found; the page of rows reaches
      the same rows through the ordering index instead, because `LIMIT 20` over
      an already-ordered index stops after twenty and never has to find the
      rest. Both are asserted, each for what it actually does — asserting the
      composite on the page of rows would be asserting a worse plan.

      Only this one of §83's four composites appears in any of the three plans;
      which of the others did not and why is in
      `docs/runbooks/scale-proof.md`, because "#83 lists an index nothing
      chooses" is a finding and not something to fix here.
    */
    expect(
      indexesUsed(filtered.total),
      withPlan("the filtered total must reach §83's composite tenant index", filtered.total),
    ).toContain("residents_municipality_id_barangay_id_idx");
    expect(
      indexesUsed(filtered.rows),
      withPlan("the filtered page must reach an index for its order", filtered.rows),
    ).toContain("residents_last_name_idx");

    for (const plan of [filtered.rows, filtered.total]) {
      expect(
        scansOf(plan, "residents"),
        withPlan("no filter may cost a scan of the registry", plan),
      ).not.toContain("Seq Scan");
    }
  });

  it("stays within §82's budget", () => {
    expectWithinBudget("a filtered page");
  });
});
