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
  budgetFor,
  CALL_MS,
  DATABASE_MS,
  median,
  REGRESSION_FACTOR,
  SAMPLES,
  WARMUPS,
} from "./helpers/budget";
import {
  explain,
  heapFetchesOf,
  indexesUsed,
  scansOf,
  statementsDuring,
  withPlan,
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
 * unfiltered total was a sequential scan of the whole table, and a bulk load
 * silently costs the trigram indexes their place in the plan — and #80
 * *recorded* both rather than fixing either, because an index is a change to
 * the slice that owns it. #81 then took the first one, as §50's list: the
 * total is answered from `residents_municipality_id_barangay_id_in_circulation_idx`
 * and this suite asserts that index by name below. The second is still open
 * and still only recorded. The runbook has both in full.
 *
 * **#91 is why that first fix has a second assertion now.** Excluding §44's
 * merged records added a clause to every registry read, and a merged record is
 * not soft-deleted — so an index left partial on `deleted_at is null` alone
 * would have been one clause short of the query it serves: still usable, no
 * longer index-*only*, and priced by the planner above reading the table. The
 * runbook has both plans; the count falls back to a sequential scan. The
 * assertions that name the index catch that shape. `Heap Fetches: 0` is the
 * one they do not: an index that held `status` as a *column* rather than in its
 * predicate, or a table whose visibility map is stale, both leave the plan
 * saying `Index Only Scan` and then visit the heap per row. Both counts below
 * are held to the figure as well as to the name.
 */

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { listResidents } = await import("@/modules/residents");

/**
 * **What was measured, written down** — the figures every later run is
 * compared against (#80, #81).
 *
 * #80 recorded the first three queries. #81 re-recorded the list, whose total
 * stopped being a sequential scan when it gave the count an index
 * (`residents_municipality_id_barangay_id_in_circulation_idx`), and added the
 * fourth: a barangay actor's first page, which is what makes the second column
 * of that index a measurement rather than a guess. A figure moves here when
 * the plan it describes moves, and the ticket that moved it says so.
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
  "the list": { rows: 0.4, total: 0.7, call: 1.2 },
  "a search": { rows: 4.6, total: 4.2, call: 5.2 },
  "a filtered page": { rows: 0.2, total: 0.5, call: 0.9 },
  "a barangay page": { rows: 0.3, total: 0.3, call: 0.9 },
  "a status filter": { rows: 0.3, total: 0.8, call: 1.2 },
} as const;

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
 * CODING_STANDARDS 1.2). It is also what made the first finding in
 * `docs/runbooks/scale-proof.md` visible: the sequential scan that counted the
 * tenant's residents read these rows too, which is the property #81's partial
 * index removed and these rows are still what would show it coming back.
 */
const OTHER_MUNICIPALITY_RESIDENT_COUNT = 5_000;

/**
 * The indexes that can find a barangay's rows by index condition rather than
 * by heap filter — §83's, #81's partial one, and #125's sex distribution index
 * (#81, #125).
 *
 * Named as a set because §52's filtered total may be served by any of them and
 * the choice is the planner's. The first two begin `(municipality_id,
 * barangay_id)` and, since the filter carries `deleted_at is null`, find
 * exactly the same rows — a tie broken on size. The third carries
 * `barangay_id` after the grouped column, so a filter that names the *sex* as
 * well binds all three of its columns and is the tightest bitmap of the three:
 * 1,196 entries against 2,408, 293 buffers against 297. It is in this set
 * because it is the same claim — the filtered total reaches an index that
 * narrows to the tenant and the barangay, rather than a scan.
 *
 * A plan that reached *none* of them is the regression worth failing on, and
 * the two counts that genuinely depend on the partial index — the list's and a
 * barangay employee's — name it on its own further down. Neither of those
 * mentions a sex, so neither can reach #125's index.
 */
const TENANT_BARANGAY_INDEXES: ReadonlySet<string> = new Set([
  "residents_municipality_id_barangay_id_idx",
  "residents_municipality_id_barangay_id_in_circulation_idx",
  "residents_scoped_sex_in_circulation_idx",
]);

const READ = "org:resident:read";
/** §51's mobile-number path is a permission (`mobileNumberSearchable`). Held
 * here so the search measured is the whole search rather than the half a
 * reader without it gets. */
const CONTACT = "org:resident:contact:read";

let municipalityId = "";
let barangayIds: string[] = [];
let context: ScopedRequestContext;
/**
 * The same municipality read by a barangay employee, whose every query
 * `actorScoped` narrows to one barangay (§22.1, §61).
 *
 * A second context rather than a second population: the rows are the same
 * rows, and what differs is the predicate they are reached by — which is the
 * whole subject of "a barangay page" below (#81).
 */
let barangayContext: ScopedRequestContext;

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

/**
 * One query, driven through the repository, explained and timed.
 *
 * The order matters and is the reason this is one function rather than three
 * steps at each call site. The statements are captured from a real call, so
 * they are the repository's; they are explained with their parameters bound,
 * so the plan is the plan for those values; and only then is the call timed
 * repeatedly, so the timing is of a warm plan rather than of the first parse.
 *
 * `as` is the actor the call is made as, and it defaults to the municipal
 * employee three of the four queries are measured as. It is a parameter
 * because `actorScoped` writes a *different predicate* for a barangay-scoped
 * reader, and a predicate is what a plan is chosen for (#81).
 */
async function measure(
  label: MeasuredQuery,
  query: ListQuery,
  as: ScopedRequestContext = context,
): Promise<void> {
  const { result, statements } = await statementsDuring(db, () =>
    listResidents(as, db, query, BASIS),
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

    await listResidents(as, db, query, BASIS);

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
        `(recorded at ${observedMs} ms; the budget is ${REGRESSION_FACTOR}x that, capped at §82's ${ceilingMs} ms)`,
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
   * Municipality-wide, which is the wider of the two scopes and the one three
   * of the four queries below are measured as: it is the plan with the most
   * rows to reach. The fourth is the same registry read by the barangay
   * employee beneath it, because `actorScoped` writes a different predicate
   * for them and #81's index has a column for it.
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
  barangayContext = {
    ...context,
    clerkUserId: "user_2scalebarangay",
    actorRole: "org:barangay_employee",
    scope: { kind: "BARANGAY", barangayId: barangayIds[0]! },
  };

  /*
    The five queries measured, once each. Each `it` below reads its own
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
  /*
    The same first page, as the barangay employee whose scope narrows it —
    no filter of their own, because the narrowing *is* `actorScoped`'s and
    what #81 needs measured is the predicate it writes (§22.1, §61).
  */
  await measure("a barangay page", { ...FIRST_PAGE }, barangayContext);
  /*
    §52's status filter on its own, which #125 added because until then it had
    no plan in either proof and was the last whole-table scan on the registry
    — see that suite's `it` below for what it was and what it is.
  */
  await measure("a status filter", { ...FIRST_PAGE, status: "ACTIVE" });
}, 300_000);

afterAll(async () => {
  if (measurements.size > 0) {
    /*
      The figures, printed. The assertions already carry each budget, so this
      is not how a regression is caught — it is how the run is *read*: ten
      plans and their execution times — the rows and the total of each of the
      five queries — next to each other, is what tells
      somebody changing an index whether they moved anything.
    */
    console.info(
      [
        "",
        `registry scale proof — ${SCALE_RESIDENT_COUNT} residents in the tenant, ${OTHER_MUNICIPALITY_RESIDENT_COUNT} outside it`,
        ...[...measurements.values()].flatMap((measurement) => [
          `  ${measurement.label} — ${measurement.matched} matched, ${measurement.callMs.toFixed(2)} ms per call (recorded at ${OBSERVED[measurement.label].call})`,
          `    rows   ${measurement.rows.executionMs.toFixed(2)} ms (recorded at ${OBSERVED[measurement.label].rows})  ${indexesUsed(measurement.rows).join(", ") || "no index"}`,
          `    total  ${measurement.total.executionMs.toFixed(2)} ms (recorded at ${OBSERVED[measurement.label].total})  ${indexesUsed(measurement.total).join(", ") || "no index"}`,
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

  /**
   * **Rows only the §44 clause removes** (#91).
   *
   * The archived rows are already here, and on their own they prove nothing
   * about this exclusion: they are soft-deleted, so `deleted_at is null`
   * removes them whatever the status test does. A lifecycle predicate that had
   * quietly lost its merged clause — or an index one clause short of it —
   * would produce the same counts and the same plans against a population of
   * only those.
   *
   * These are the rows that tell the two apart: merged, and deliberately not
   * soft-deleted, exactly as §44's controlled merge will leave them. Both
   * counts are asserted because both are load-bearing, and the second is the
   * one easy to lose in a fixture edit.
   */
  it("holds merged residents the lifecycle predicate has to exclude on the status alone", async () => {
    const [counted] = (
      await db.execute(
        sql`select count(*) filter (where ${residents.status} = 'MERGED')::int as merged,
                   count(*) filter (
                     where ${residents.status} = 'MERGED' and ${residents.deletedAt} is null
                   )::int as merged_not_deleted,
                   count(*) filter (where ${residents.status} = 'ARCHIVED')::int as archived
              from ${residents}
             where ${residents.municipalityId} = ${municipalityId}`,
      )
    ).rows as { merged: number; merged_not_deleted: number; archived: number }[];

    expect(counted!.merged).toBeGreaterThan(0);
    expect(counted!.merged).toBe(counted!.merged_not_deleted);
    expect(counted!.archived).toBeGreaterThan(0);
  });
});

describe("the list: one page of the registry (§50, §82)", () => {
  it("reaches the page through §83's last_name index", () => {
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
   * **#80's finding, fixed** (#81) **and kept fixed** (#91).
   *
   * The total over an unfiltered list was a sequential scan of the whole
   * `residents` table — not of the tenant's slice of it — because no index §83
   * named could answer it: `residents_municipality_id_status_idx` finds the
   * tenant's rows by its leading column, but `deleted_at` is not in it, so
   * every one of them needed a heap visit and the planner was right to read
   * the table instead.
   *
   * `residents_municipality_id_barangay_id_in_circulation_idx` is the answer
   * §50's list now gets: the *whole* of `residentLifecycle`'s default arm is
   * the index's own predicate, so the count is an index-only scan over the
   * tenant's entries and touches the heap not at all.
   *
   * "The whole of" is #91's contribution. #81's index left as it was still
   * *matches* the new predicate — `deleted_at is null` is implied — but it no
   * longer covers it, so `status` has to be tested from the heap for every
   * entry found, and the planner prices that above reading the table. The
   * runbook has both plans; what this suite would have seen is a sequential
   * scan of the whole table again.
   *
   * Its own test, and four assertions rather than one, because what matters
   * about this plan is a conjunction that no single check covers: an index
   * scan that still visited the heap for every row would satisfy "not a
   * sequential scan" while paying most of the cost the finding was about, a
   * scan of some *other* index would satisfy both while the index this ticket
   * added went unused, and a plan that says `Index Only Scan` and fetches ten
   * thousand heap tuples would satisfy all three — which is what an index
   * holding `status` as a column rather than in its predicate, or an
   * unvacuumed table, actually look like. `docs/runbooks/scale-proof.md`
   * records the measured plan and what it replaced.
   */
  it("counts the registry through #81's partial index, without touching the heap", () => {
    const list = measured("the list");

    expect(
      indexesUsed(list.total),
      withPlan(
        "the unfiltered total must be answered from #81's partial index",
        list.total,
      ),
    ).toContain("residents_municipality_id_barangay_id_in_circulation_idx");
    expect(
      scansOf(list.total, "residents"),
      withPlan(
        "the unfiltered total was #80's finding — a sequential scan of the whole " +
          "table — and #81's index is what it must not be one any more.",
        list.total,
      ),
    ).not.toContain("Seq Scan");
    /*
      The half of the fix a scan type alone does not say. `deleted_at is null`
      is the index's predicate rather than a condition left over for the rows,
      so there is nothing to recheck and no visibility left to establish on a
      vacuumed table — which is what "the tenant's entries rather than the
      whole table" actually means, and what an index scan that fetched every
      heap tuple would quietly stop delivering.
    */
    expect(
      scansOf(list.total, "residents"),
      withPlan("the unfiltered total must be answerable from the index alone", list.total),
    ).toContain("Index Only Scan");
    /*
      And the figure that says the scan *was* index-only rather than only
      called one (#91). `Index Only Scan` is the planner's intent; `Heap
      Fetches` is what it cost, and the two come apart in the two ways the
      assertions above cannot see: an index carrying `status` as a column
      rather than in its predicate would satisfy every one of them and pay a
      heap visit per row, and so would this one over a table nobody had
      vacuumed.

      `null` rather than a number would mean no index-only scan of `residents`
      at all, which the assertion above has already ruled out; it is
      distinguished here so this cannot pass by reading "nothing measured" as
      "nothing fetched".
    */
    expect(
      heapFetchesOf(list.total, "residents"),
      withPlan(
        "the unfiltered total must touch the heap not at all — the whole of " +
          "its lifecycle predicate is the index's own predicate",
        list.total,
      ),
    ).toBe(0);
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

describe("a status filter on its own: §52's ACTIVE arm (§47, §52, §82; #125)", () => {
  /**
   * **The last whole-table scan on the registry, and it was found by a code
   * review rather than by this suite** (#125).
   *
   * §52's status filter narrowed to `ACTIVE` is `residentLifecycle`'s ACTIVE
   * arm — `status = 'ACTIVE' and deleted_at is null` — and until #125 no index
   * carried both halves: #81's pair is partial on the registry's *weaker*
   * exclusion, so `status` was left to a heap visit, and the planner priced
   * that above reading the table and read the table. 441 buffers, 3.9 ms, a
   * sequential scan of all 15,000 rows to count the tenant's 9,613. It is
   * #80's first finding a fifth time, in the one §52 filter neither proof had
   * a plan for.
   *
   * `residents_municipality_id_id_barangay_id_active_idx` was added for §48's
   * duplicates card and is partial on exactly this predicate, so it answers
   * this too: 82 buffers, 1.2 ms, `Heap Fetches: 0`. The index was not added
   * for this query and this query is now a second reason to keep it, which is
   * why it is asserted here rather than left as a note — an index with an
   * undocumented second reader is one somebody narrows without knowing.
   *
   * The *page* of rows is not asserted against it and should not be: twenty
   * rows in §50's order stop after twenty, so `residents_last_name_idx` is the
   * right plan there and a composite would be the worse one. That is the same
   * split the filtered page above makes.
   */
  it("answers §52's ACTIVE total from the index alone rather than a scan", () => {
    const filtered = measured("a status filter");

    expect(filtered.matched).toBeGreaterThan(0);

    expect(
      indexesUsed(filtered.total),
      withPlan(
        "§52's ACTIVE total must reach the index partial on that exact arm — " +
          "without it the planner reads the whole table",
        filtered.total,
      ),
    ).toContain("residents_municipality_id_id_barangay_id_active_idx");
    expect(
      scansOf(filtered.total, "residents"),
      withPlan("the total must be answered from the index alone", filtered.total),
    ).toEqual(["Index Only Scan"]);
    expect(
      heapFetchesOf(filtered.total, "residents"),
      withPlan(
        "a heap fetch per entry is what cost this count the index before #125",
        filtered.total,
      ),
    ).toBe(0);

    for (const plan of [filtered.rows, filtered.total]) {
      expect(
        scansOf(plan, "residents"),
        withPlan("neither half may scan the registry", plan),
      ).not.toContain("Seq Scan");
    }
  });

  it("stays within §82's budget", () => {
    expectWithinBudget("a status filter");
  });
});

describe("a filtered page: §52's filters together (§52, §82)", () => {
  it("reaches a composite tenant index, and no filter costs a scan", () => {
    const filtered = measured("a filtered page");

    expect(filtered.matched).toBeGreaterThan(0);
    expect(filtered.matched).toBeLessThan(SCALE_RESIDENT_COUNT / 10);

    /*
      A tenant-and-barangay index on the total, where the whole filtered set
      has to be found; the page of rows reaches the same rows through the
      ordering index instead, because `LIMIT 20` over an already-ordered index
      stops after twenty and never has to find the rest. Both are asserted,
      each for what it actually does — asserting a composite on the page of
      rows would be asserting a worse plan.

      **Any of the three, and deliberately not one by name.** This filter
      carries `deleted_at is null` (`residentLifecycle`), so §83's
      `residents_municipality_id_barangay_id_idx` and #81's partial index find
      exactly the same rows and the choice between them is a tie broken on
      size. #125's `residents_scoped_sex_in_circulation_idx` joined the set and
      now wins it, because this filter names a sex and that index carries the
      barangay *after* the sex — all three columns bind, and the bitmap is half
      the size (1,196 entries against 2,408, 293 buffers against 297). The work
      is still the heap visit for the age and the status, which none of them
      avoids, and the figure is the same. Pinning the winner of a tie would
      make this test report a regression the day the statistics move it, and
      there would be no regression: what this page needs is *an* index that
      narrows to the tenant and the barangay rather than a scan, and that is
      what is asserted. The counts that have to
      name #81's index by name are the two that can be answered from it
      alone — the list's and the barangay employee's — and they do.
    */
    expect(
      indexesUsed(filtered.total).filter((name) => TENANT_BARANGAY_INDEXES.has(name)),
      withPlan("the filtered total must reach a tenant-and-barangay index", filtered.total),
    ).not.toHaveLength(0);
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

describe("a barangay page: the same registry, one barangay's scope (§22.1, §50)", () => {
  /**
   * **Why #81's index has a second column** (§22.1, §61).
   *
   * `actorScoped` adds `barangay_id = <the actor's>` to every read a barangay
   * employee makes, so their unfiltered total is the tenant, the barangay and
   * the soft-delete exclusion — a predicate `(municipality_id) WHERE
   * deleted_at IS NULL` can only answer by finding the tenant's rows and
   * visiting the heap for each to test the barangay. #81 built both shapes
   * against this population and read the plans: the pair answers this count
   * from the index alone at a fraction of the single column's figure, answers
   * the municipality-wide count above exactly as well, and occupies the same
   * pages, because two columns of eight distinct pairs deduplicate.
   *
   * Measured here rather than argued in a comment, so that the column has a
   * test to lose if it ever stops earning its place. The runbook carries the
   * two candidates' figures side by side.
   */
  it("counts one barangay's residents from #81's index alone", () => {
    const page = measured("a barangay page");

    // One barangay of several, so the scope narrowed the registry rather than
    // returning it: strictly fewer rows than the municipality-wide list, and
    // not none.
    expect(page.matched).toBeGreaterThan(0);
    expect(page.matched).toBeLessThan(measured("the list").matched);

    expect(
      indexesUsed(page.total),
      withPlan("a barangay actor's total must reach #81's partial index", page.total),
    ).toContain("residents_municipality_id_barangay_id_in_circulation_idx");
    expect(
      scansOf(page.total, "residents"),
      withPlan(
        "a barangay actor's total must be answerable from the index alone — " +
          "the barangay is the index's second column for exactly this plan",
        page.total,
      ),
    ).toContain("Index Only Scan");
    expect(
      heapFetchesOf(page.total, "residents"),
      withPlan("a barangay actor's total must touch the heap not at all", page.total),
    ).toBe(0);

    for (const plan of [page.rows, page.total]) {
      expect(
        scansOf(plan, "residents"),
        withPlan("a barangay actor's page must not scan the registry", plan),
      ).not.toContain("Seq Scan");
    }
  });

  it("stays within §82's budget", () => {
    expectWithinBudget("a barangay page");
  });
});
