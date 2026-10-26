import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  auditLogs,
  barangays,
  duplicateCandidates,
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
  aggregateStrategiesOf,
  explain,
  heapFetchesOf,
  indexesUsed,
  scansOf,
  statementsDuring,
  withPlan,
  type QueryPlan,
} from "./helpers/query-plan";
import {
  populateDuplicateBacklog,
  SCALE_DUPLICATE_PAIR_COUNT,
} from "./helpers/duplicate-backlog-population";
import {
  populateRegistry,
  SCALE_AS_OF,
  SCALE_RESIDENT_COUNT,
} from "./helpers/registry-population";

/**
 * **§82's performance requirement for §48's dashboard, proved rather than
 * asserted** (#124, PRD §40, §47, §48, §49, §61, §82, §83).
 *
 * Phase 9 put eleven figures on a page and every one of them is an aggregate
 * over the registry — a count of a municipality, a distribution across it, a
 * grouping below a barangay. Not one of them returns a row a reader could
 * notice was missing: a figure computed by reading the whole table looks
 * exactly like a figure computed from an index, and is indistinguishable from
 * it on the seven-row roster the integration suite runs against. So the
 * dashboard is the surface where a scan costs the most and shows the least,
 * which is why it gets a proof of its own.
 *
 * It is `./resident-registry-scale.test.ts`'s proof applied to a second set of
 * queries, and it makes the same three claims:
 *
 * 1. **The plans name the indexes.** Asserted by index name and not by the
 *    absence of `Seq Scan`, because "no sequential scan" is also true of a
 *    plan that found the rows through the wrong index — and never by timing,
 *    which is how a suite acquires a flake. Every aggregate here is now
 *    index-served; the two that #124 asserted *as scans*, on #119's argument
 *    that neither column is selective enough to index, are #125's first
 *    finding and are asserted by index name like the rest.
 * 2. **The queries are the repository's own.** Every statement explained below
 *    was read off `pg`'s entry point during a real call to the exported
 *    aggregate (`./helpers/query-plan.ts`), so a plan here cannot be a plan for
 *    a query written to look good.
 * 3. **The figures are recorded.** Each measurement carries its budget into
 *    the assertion and its measured value into the report printed at the end.
 *
 * **The population is the registry proof's**, unchanged and deliberately so:
 * 10,000 residents in the tenant and 5,000 in a municipality it must never
 * see, the same archived and merged minorities, the same fixed `SCALE_AS_OF`.
 * A figure on this dashboard and a total on §50's list are the same predicate
 * reached from two places, so measuring them against two populations would
 * make the one comparison worth having impossible. One table is added to it —
 * §44's backlog (`./helpers/duplicate-backlog-population.ts`), because §48's
 * "Potential duplicates" is the one card whose aggregate is not this module's
 * and not over `residents`.
 *
 * **Four findings came out of it, and all four are fixed here rather than
 * recorded**, which is where this departs from #80. #80 found a sequential
 * scan and left it for #81 because an index is a change to the slice that owns
 * it; all of these are changes to *this* phase's own work, made while the
 * phase is open. #124 found and fixed the first two, and left the second two
 * measured but undecided because they were other tickets' decisions to take;
 * #125 is those decisions, taken:
 *
 * - §48's **age-group card was a sequential scan of the whole `residents`
 *   table** — 15,000 rows read to count the tenant's 9,613 — because
 *   `residents_municipality_id_date_of_birth_idx` is not partial on the
 *   lifecycle and so could not answer it from the index alone. #124 adds the
 *   partial twin (`src/db/schema/residents.ts`), exactly as #81 did for §50's
 *   total, and the card is an index-only scan with `Heap Fetches: 0`.
 * - §48's **population-by-barangay chart asked for a column its own index does
 *   not carry.** `count(residents.id)` and `count(residents.barangay_id)`
 *   answer the same figure — both columns are `not null` — but only the second
 *   is in `residents_municipality_id_barangay_id_in_circulation_idx`, and
 *   asking for the first cost the plan a heap visit per row and therefore the
 *   index: a hash join over a sequential scan, with the whole tenant sorted to
 *   group four barangays. The repository's own docstring claimed the index,
 *   named this ticket as what would check it, and was wrong until it did.
 * - §49's **two closed-set distributions were a sequential scan of the whole
 *   table too**, and #124 pinned that scan rather than fixing it because #119
 *   had argued the columns were not worth indexing. Selectivity was the wrong
 *   test for an aggregate that must read every value: the pair of partial
 *   indexes below covers them instead, and both cards are index-only at
 *   `Heap Fetches: 0`, under §48's scope and §49's alike.
 * - §48's **duplicates card resolved each pair's residents through
 *   `residents_pkey`**, which leads with `id` and is therefore narrowed by no
 *   tenant at all — the municipality, the status and `deleted_at` were heap
 *   filters over a deployment-wide index, twice, for one integer. A partial
 *   index on `pairInCirculation` makes both sides index-only. The join itself
 *   stays, and `docs/runbooks/scale-proof.md` records why it is the cheaper of
 *   the two correct plans rather than a thing left undone.
 *
 * **It runs deliberately** — `pnpm test:scale`, absent from `pnpm test:run`
 * and from both workflows, for `./resident-registry-scale.test.ts`'s reasons.
 * `docs/runbooks/scale-proof.md` is how to run it and what it found.
 */

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const dashboard = await import("@/modules/dashboard");
const { recentActivityWindow } = dashboard;
const { countPendingDuplicateCandidates } = await import("@/modules/duplicates");

/**
 * **What was measured, written down** — the figures every later run is
 * compared against (#124).
 *
 * Taken from `EXPLAIN (ANALYZE)`'s own `Execution Time` on a local Postgres 16
 * container at 15,000 residents and 1,000 candidate pairs, worst of several
 * runs. `db` is the statement's own time; `call` is the median of nine calls
 * through the repository, which includes the driver and the row mapping.
 *
 * **Three of them moved *down* in #125 and were lowered rather than left where
 * they were** — the two distributions and the duplicates card, the three
 * figures its indexes were added for. A budget kept above a figure the fix
 * made smaller is a regression the suite would let through silently, which is
 * the one way a number here can be wrong without anybody noticing. The two
 * barangay-scoped entries beside them are new measurements rather than moved
 * ones.
 *
 * Moving one of these is a deliberate act with a reason attached: either the
 * query changed and this is the new normal, or it did not and the number is
 * being raised to make a failure go away.
 */
const OBSERVED = {
  "the total": { db: 0.7, call: 1.0 },
  "the archived total": { db: 0.1, call: 0.5 },
  "the age groups": { db: 1.0, call: 1.3 },
  "the sex distribution": { db: 1.0, call: 1.2 },
  "the civil-status distribution": { db: 1.0, call: 1.2 },
  "the active barangays": { db: 0.1, call: 0.5 },
  "population by barangay": { db: 3.1, call: 2.6 },
  "new registrations": { db: 0.2, call: 0.5 },
  "recently updated": { db: 0.2, call: 0.5 },
  "potential duplicates": { db: 0.9, call: 1.6 },
  "a barangay's total": { db: 0.3, call: 0.6 },
  "a barangay's age groups": { db: 0.5, call: 0.8 },
  "a barangay's sex distribution": { db: 0.4, call: 0.7 },
  "a barangay's potential duplicates": { db: 0.6, call: 1.4 },
  "population by purok": { db: 1.3, call: 1.6 },
} as const;

type MeasuredAggregate = keyof typeof OBSERVED;

/** §40's thresholds and the day to read them against — the population's own
 * day, imported rather than restated, because the age-group counts measured
 * below are ranges of dates of birth computed from it. */
const BASIS = {
  thresholds: { minorMaxAge: 17, seniorMinAge: 60 },
  asOf: SCALE_AS_OF,
} as const;

/**
 * §48's thirty days, ending on the population's own last day rather than on
 * the clock's.
 *
 * `recentActivityWindow()` defaults to today, and today is not `SCALE_AS_OF` —
 * the population's registration instants are drawn back from that fixed day,
 * so a window ending on the real today would match nothing and would measure
 * an empty range scan against an index that had nothing to find. The day is
 * therefore passed, which is what that parameter exists for.
 *
 * **Computed by the production function and not written out as two dates.**
 * The window has to be `RECENT_ACTIVITY_DAYS` long and has to end on the day
 * the population was drawn back from; a hand-written pair satisfies both
 * today and silently stops satisfying either the moment `SCALE_AS_OF` or §48's
 * span moves — and the failure is a range scan that matches nothing, which
 * still produces a plan and a figure.
 */
const WINDOW = recentActivityWindow(SCALE_AS_OF);

/**
 * A second municipality's residents, which the tenant must never see —
 * `./resident-registry-scale.test.ts`'s, at the same size and for the same
 * reason.
 *
 * It matters more here than there. Three of the plans below read *every* row
 * the tenant predicate admits rather than a page of twenty, so a predicate
 * that had quietly stopped applying would not merely return a wrong number —
 * it would return a number that still looks like a municipality's population.
 * These rows are what a sequential scan of the table reads and an index-only
 * scan of the tenant's entries does not, and the buffer counts in
 * `docs/runbooks/scale-proof.md` are the difference.
 */
const OTHER_MUNICIPALITY_RESIDENT_COUNT = 5_000;

/** #81's partial index — the one most of this dashboard is answered from. */
const IN_CIRCULATION_INDEX =
  "residents_municipality_id_barangay_id_in_circulation_idx";
/** #124's, the same shape over §40's column: what §48's age-group card is
 * answered from. */
const AGE_GROUP_INDEX =
  "residents_municipality_id_date_of_birth_in_circulation_idx";
/**
 * #13's partial index `(municipality_id, barangay_id, date_of_birth)` added for
 * §53's age-group-by-barangay reports, which also makes §49's barangay-scoped
 * age-group card an index-only scan with `Heap Fetches: 0`.
 */
const SCOPED_AGE_GROUP_INDEX =
  "residents_scoped_birth_date_in_circulation_idx";
/**
 * #125's pair, the same shape again over §39's two closed sets — what §49's
 * distributions are answered from since #124's first finding was taken.
 *
 * They carry `barangay_id` *after* the grouped column, so one index serves the
 * municipal card and §49's barangay one without becoming reachable for
 * anything #81's narrower pair already serves — `src/db/schema/residents.ts`
 * has the three shapes that were measured. The assertions below name each
 * under both scopes, which is what keeps that third column earning its place.
 */
const SEX_INDEX = "residents_scoped_sex_in_circulation_idx";
const CIVIL_STATUS_INDEX = "residents_scoped_civil_status_in_circulation_idx";
/**
 * #125's third: what §44's candidate pairs are resolved to their residents
 * through.
 *
 * Partial on `pairInCirculation` and carrying the barangay `pairWithinScope`
 * asks for, so both sides of the join are index-only over the tenant's own
 * active entries instead of `residents_pkey` — which leads with `id` and is
 * therefore not narrowed by the tenant at all.
 */
const PAIR_LOOKUP_INDEX = "residents_municipality_id_id_barangay_id_active_idx";

/**
 * The two indexes §44's backlog can be reached by, named as a set.
 *
 * §48's card counts `status = 'PENDING'` and asks for no order, so
 * `duplicate_candidates_municipality_id_status_idx` is the one the planner
 * picks at the backlog size measured here; `duplicate_candidates_pending_queue_idx`
 * is partial on the same status and finds exactly the same rows, so the choice
 * between them is a tie broken on size and on how much of the backlog is
 * pending. A plan that reached *neither* is the regression worth failing on.
 */
const BACKLOG_INDEXES: ReadonlySet<string> = new Set([
  "duplicate_candidates_municipality_id_status_idx",
  "duplicate_candidates_pending_queue_idx",
]);

const READ = "org:report:read";
/** §48's duplicates card is behind its own permission (#121), held here so the
 * figure measured is the one a reader of that card actually gets. */
const DUPLICATES = "org:duplicate:read";

let municipalityId = "";
let barangayIds: string[] = [];
/** A municipal employee, whose every figure covers the municipality. */
let context: ScopedRequestContext;
/**
 * The same municipality read by a barangay employee, whose every query
 * `actorScoped` narrows to one barangay (§22.1, §49, §61).
 *
 * A second context rather than a second population: §49's barangay dashboard
 * is §48's widgets unchanged, and what differs between the two pages is the
 * predicate the aggregates are computed under. Three of the measurements below
 * are taken as this reader, including the one aggregate that exists only at
 * this scope (§49's puroks).
 */
let barangayContext: ScopedRequestContext;

/** One measured aggregate: the plan of its single statement, and how long the
 * call took. */
type Measurement = {
  readonly label: MeasuredAggregate;
  readonly plan: QueryPlan;
  readonly callMs: number;
};

/**
 * Every measurement, taken once in `beforeAll` and read by name — the registry
 * proof's arrangement, for its reason: a measurement taken inside one `it` and
 * read by another is a test that depends on its sibling having run, and a
 * single `-t` run would report the wrong thing.
 */
const measurements = new Map<MeasuredAggregate, Measurement>();

function measured(aggregate: MeasuredAggregate): Measurement {
  const measurement = measurements.get(aggregate);

  if (measurement === undefined) {
    throw new Error(`${aggregate} was not measured`);
  }

  return measurement;
}

/**
 * One aggregate, driven through its exported function, explained and timed.
 *
 * The order matters and is the reason this is one function rather than three
 * steps at each call site: the statement is captured from a real call, so it
 * is the repository's; it is explained with its parameters bound, so the plan
 * is the plan for those values; and only then is the call timed repeatedly, so
 * the timing is of a warm plan rather than of the first parse.
 *
 * **Exactly one statement, asserted rather than assumed.** Every aggregate
 * here answers in a single round trip — that is CODING_STANDARDS 4.7's rule
 * about an aggregate being a query — so "the statement" is unambiguous and a
 * figure that had started fetching rows to reduce them in the process would
 * fail here rather than quietly being measured one statement at a time.
 */
async function measure(
  label: MeasuredAggregate,
  run: () => Promise<unknown>,
): Promise<void> {
  const { statements } = await statementsDuring(db, run);

  expect(
    statements.map((statement) => statement.text),
    `${label}: an aggregate is one statement (CODING_STANDARDS 4.7)`,
  ).toHaveLength(1);

  const samples: number[] = [];

  for (let attempt = 0; attempt < WARMUPS + SAMPLES; attempt += 1) {
    const started = performance.now();

    await run();

    if (attempt >= WARMUPS) {
      samples.push(performance.now() - started);
    }
  }

  measurements.set(label, {
    label,
    plan: await explain(db, statements[0]!),
    callMs: median(samples),
  });
}

/** §82's budget for one aggregate, as two assertions over the figures #124
 * recorded for it. */
function expectWithinBudget(aggregate: MeasuredAggregate): void {
  const measurement = measured(aggregate);
  const observed = OBSERVED[aggregate];
  const check = (
    what: string,
    actualMs: number,
    observedMs: number,
    ceilingMs: number,
  ) => {
    const budget = budgetFor(observedMs, ceilingMs);

    expect(
      actualMs,
      `${aggregate}: ${what} took ${actualMs.toFixed(2)} ms against a budget of ${budget.toFixed(2)} ms ` +
        `(recorded at ${observedMs} ms; the budget is ${REGRESSION_FACTOR}x that, capped at §82's ${ceilingMs} ms)`,
    ).toBeLessThan(budget);
  };

  check("the statement", measurement.plan.executionMs, observed.db, DATABASE_MS);
  check("the whole call", measurement.callMs, observed.call, CALL_MS);
}

/** Neither of the registry's tables may be read end to end for a figure. */
function expectNoScan(aggregate: MeasuredAggregate): void {
  const { plan } = measured(aggregate);

  for (const relation of ["residents", "barangays", "duplicate_candidates"]) {
    expect(
      scansOf(plan, relation),
      withPlan(`${aggregate} must not scan ${relation}`, plan),
    ).not.toContain("Seq Scan");
  }
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters}, ${duplicateCandidates} cascade`,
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
  await populateDuplicateBacklog(db, { municipalityId, barangayIds });

  /*
    A municipal employee's context, built directly rather than resolved from a
    request, as `./resident-registry-scale.test.ts` builds one: the subject
    here is the statement each aggregate sends, and the pipeline that would
    resolve this context is exercised at the route seam by
    `tests/integration/dashboard-*.test.ts` with Clerk faked.
  */
  context = {
    municipalityId,
    clerkUserId: "user_2scaledashboard",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: "org:municipal_employee",
    permissions: [READ, DUPLICATES],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "0192f0c9-0000-7000-8000-000000000124",
    ipAddress: null,
    userAgent: null,
  };
  barangayContext = {
    ...context,
    clerkUserId: "user_2scaledashboardbarangay",
    actorRole: "org:barangay_employee",
    scope: { kind: "BARANGAY", barangayId: barangayIds[0]! },
  };

  /*
    Every figure on both dashboards, measured once each. §48's municipality-wide
    page first, then the three §49 reads whose predicate differs.
  */
  await measure("the total", () =>
    dashboard.countResidentsInCirculation(context, db),
  );
  await measure("the archived total", () =>
    dashboard.countArchivedResidents(context, db),
  );
  await measure("the age groups", () =>
    dashboard.countResidentsByAgeGroup(context, db, BASIS),
  );
  await measure("the sex distribution", () =>
    dashboard.countResidentsBySex(context, db),
  );
  await measure("the civil-status distribution", () =>
    dashboard.countResidentsByCivilStatus(context, db),
  );
  await measure("the active barangays", () =>
    dashboard.countActiveBarangays(context, db),
  );
  await measure("population by barangay", () =>
    dashboard.residentsByBarangay(context, db),
  );
  await measure("new registrations", () =>
    dashboard.countResidentsRegisteredWithin(context, db, WINDOW),
  );
  await measure("recently updated", () =>
    dashboard.countResidentsUpdatedWithin(context, db, WINDOW),
  );
  await measure("potential duplicates", () =>
    countPendingDuplicateCandidates(context, db),
  );
  await measure("a barangay's total", () =>
    dashboard.countResidentsInCirculation(barangayContext, db),
  );
  await measure("a barangay's age groups", () =>
    dashboard.countResidentsByAgeGroup(barangayContext, db, BASIS),
  );
  await measure("a barangay's sex distribution", () =>
    dashboard.countResidentsBySex(barangayContext, db),
  );
  await measure("a barangay's potential duplicates", () =>
    countPendingDuplicateCandidates(barangayContext, db),
  );
  await measure("population by purok", () =>
    dashboard.residentsByPurok(barangayContext, db),
  );
}, 300_000);

afterAll(async () => {
  if (measurements.size > 0) {
    /*
      The figures, printed. The assertions already carry each budget, so this
      is not how a regression is caught — it is how the run is *read*: fifteen
      plans and their execution times, next to each other, is what tells
      somebody changing an index whether they moved anything.
    */
    console.info(
      [
        "",
        `dashboard scale proof — ${SCALE_RESIDENT_COUNT} residents in the tenant, ` +
          `${OTHER_MUNICIPALITY_RESIDENT_COUNT} outside it, ${SCALE_DUPLICATE_PAIR_COUNT} candidate pairs`,
        ...[...measurements.values()].map(
          (measurement) =>
            `  ${measurement.label.padEnd(30)} ${measurement.plan.executionMs.toFixed(2)} ms ` +
            `(recorded at ${OBSERVED[measurement.label].db})  ` +
            `${measurement.callMs.toFixed(2)} ms per call  ` +
            `${indexesUsed(measurement.plan).join(", ") || "no index"}`,
        ),
      ].join("\n"),
    );
  }

  await closeClient(db);
});

describe("the population the plans are measured against (§83)", () => {
  it("is the registry proof's, with §44's backlog added to it", async () => {
    const [counted] = (
      await db.execute(
        sql`select (select count(*)::int from ${residents}
                     where ${residents.municipalityId} = ${municipalityId}) as tenant,
                   (select count(*)::int from ${residents}) as all_rows,
                   (select count(*)::int from ${duplicateCandidates}
                     where ${duplicateCandidates.status} = 'PENDING') as pending,
                   (select count(*)::int from ${duplicateCandidates}) as pairs`,
      )
    ).rows as {
      tenant: number;
      all_rows: number;
      pending: number;
      pairs: number;
    }[];

    expect(counted!.tenant).toBe(SCALE_RESIDENT_COUNT);
    // The rows the tenant predicate has to exclude — see the constant's note.
    expect(counted!.all_rows).toBe(
      SCALE_RESIDENT_COUNT + OTHER_MUNICIPALITY_RESIDENT_COUNT,
    );
    expect(counted!.pairs).toBe(SCALE_DUPLICATE_PAIR_COUNT);
    // And the decided pairs `status = 'PENDING'` has to remove.
    expect(counted!.pending).toBeGreaterThan(0);
    expect(counted!.pending).toBeLessThan(counted!.pairs);
  });
});

describe("§48's counts: the tenant's own entries, never the table (§47, §48, §82)", () => {
  /**
   * The figure §48 opens with, and §50's own unfiltered total — one predicate
   * reached from two places, so this plan and the one
   * `./resident-registry-scale.test.ts` names for the list are necessarily the
   * same plan. Asserted from both sides for that reason: the day they diverge,
   * one of the two figures has stopped being the other.
   */
  it("counts the population from #81's partial index, without touching the heap", () => {
    const { plan } = measured("the total");

    expect(
      indexesUsed(plan),
      withPlan("§48's total must be answered from #81's partial index", plan),
    ).toContain(IN_CIRCULATION_INDEX);
    expect(
      scansOf(plan, "residents"),
      withPlan("§48's total must be answerable from the index alone", plan),
    ).toContain("Index Only Scan");
    /*
      The figure that says the scan *was* index-only rather than only called
      one (#91): the whole of the query's lifecycle predicate is the index's
      own predicate, so there is nothing left to test from the heap.
    */
    expect(
      heapFetchesOf(plan, "residents"),
      withPlan("§48's total must touch the heap not at all", plan),
    ).toBe(0);
    expectNoScan("the total");
  });

  /**
   * §47's withdrawn records, which are the one figure here that is *not*
   * answered from #81's index — and could not be.
   *
   * `residentsArchived` is the status alone, because §47's archive **is** the
   * soft delete, so the predicate this figure carries is precisely the one
   * #81's partial index excludes. `residents_municipality_id_status_idx` is
   * what answers it, which is the reason §83's non-partial composites are
   * still worth their write cost after #81 — stated in that index's own
   * docstring and measured here.
   */
  it("counts §47's archived records from the status index", () => {
    const { plan } = measured("the archived total");

    expect(
      indexesUsed(plan),
      withPlan(
        "§47's archived total must reach the tenant-and-status index — #81's " +
          "partial index excludes exactly these rows",
        plan,
      ),
    ).toContain("residents_municipality_id_status_idx");
    expect(
      heapFetchesOf(plan, "residents"),
      withPlan("§47's archived total must touch the heap not at all", plan),
    ).toBe(0);
    expectNoScan("the archived total");
  });

  /**
   * §48's two activity figures, which are the pair #79 and §83 built the
   * timestamp indexes for (#120).
   *
   * What is actually being asserted is that the window reached SQL as two
   * bound instants against a bare column. A predicate written as
   * `date(created_at) >= …`, or as an interval computed in SQL, would be a
   * function applied to the column, would reach neither index, and would cost
   * a scan of the tenant — and nothing on the page or in the gate would say
   * so, because the figure would be identical.
   */
  it("counts §48's activity windows from the timestamp indexes", () => {
    for (const [aggregate, index] of [
      ["new registrations", "residents_municipality_id_created_at_idx"],
      ["recently updated", "residents_municipality_id_updated_at_idx"],
    ] as const) {
      const { plan } = measured(aggregate);

      expect(
        indexesUsed(plan),
        withPlan(
          `${aggregate} must reach ${index} — the window is a bare column ` +
            "against two bound instants for exactly this reason",
          plan,
        ),
      ).toContain(index);
      expectNoScan(aggregate);
    }
  });

  /**
   * §48's coverage figure, over the *units* rather than the people (#118).
   *
   * A different table and therefore a different index: a barangay row is not
   * attributed to a barangay, it is one, so this is `actorScopedBarangays` and
   * `barangays_municipality_id_idx`. Four rows at this size, which is what a
   * Philippine municipality has — the assertion is the index by name, because
   * the figure a scan of this table would cost is not the point. What would be
   * a finding is a plan that reached it without the tenant predicate.
   */
  it("counts §48's active barangays through the tenant index on that table", () => {
    const { plan } = measured("the active barangays");

    expect(
      indexesUsed(plan),
      withPlan("§48's coverage figure must reach the barangay tenant index", plan),
    ).toContain("barangays_municipality_id_idx");
    expectNoScan("the active barangays");
  });

  for (const aggregate of [
    "the total",
    "the archived total",
    "new registrations",
    "recently updated",
    "the active barangays",
  ] as const) {
    it(`${aggregate} stays within §82's budget`, () => {
      expectWithinBudget(aggregate);
    });
  }
});

describe("§48's age groups: ranges of dates of birth, not a function per row (§40, §48)", () => {
  /**
   * **The criterion this proof exists for, and the finding it caught** (#124).
   *
   * §40's three groups are derived from `date_of_birth` at query time, and
   * there are two ways to write that. One is a range of dates of birth
   * computed from the thresholds before the statement is sent
   * (`birthDateRangeForAgeGroup`); the other is a function applied to the
   * column for every row — `age(date_of_birth)`, `extract(year from …)`, a
   * subtraction against `now()`. They return the same three numbers, they cost
   * the same on the seed's seven residents, and no test anywhere in the
   * pull-request gate can tell them apart. At a municipality's scale the
   * second is a scan with a function call per row and cannot use an index at
   * all.
   *
   * So the assertion is the index by name, and a date-of-birth index at that:
   * it is the only check that fails if the expression ever moves onto the
   * column. `Index Only Scan` and `Heap Fetches: 0` are asserted beside it
   * because the name alone would still be satisfied by a plan that found the
   * entries and then visited the heap for each — which is exactly what this
   * query did before #124 added the partial index, except that the planner was
   * right to read the whole table instead of paying it.
   *
   * The three ranges are in the aggregates and not in the `WHERE`, so the
   * index condition is the tenant alone and the scan walks every one of that
   * municipality's entries. That is the correct shape for a figure that has to
   * classify the whole population, and it is why the index has to be partial
   * on the lifecycle rather than merely leading with the tenant: without the
   * predicate there is nothing to answer `deleted_at is null` from.
   */
  it("counts §40's groups from #124's partial date-of-birth index", () => {
    const { plan } = measured("the age groups");

    expect(
      indexesUsed(plan),
      withPlan(
        "§48's age-group card must be answered from the date-of-birth index — " +
          "a plan without it is §40's classification applied per row",
        plan,
      ),
    ).toContain(AGE_GROUP_INDEX);
    expect(
      scansOf(plan, "residents"),
      withPlan(
        "§48's age-group card was a sequential scan of the whole table before " +
          "#124's index and must not be one again",
        plan,
      ),
    ).toContain("Index Only Scan");
    expect(
      heapFetchesOf(plan, "residents"),
      withPlan("§48's age-group card must touch the heap not at all", plan),
    ).toBe(0);
    expectNoScan("the age groups");
  });

  /**
   * **§49's same card, and deliberately a different index** (§22.1, §49, §61).
   *
   * `actorScoped` adds `barangay_id = <the actor's>` for a barangay employee,
   * and #124's index does not carry a barangay — whereas #13's
   * `residents_scoped_birth_date_in_circulation_idx` carries `(municipality_id,
   * barangay_id, date_of_birth)`, narrowing to the one unit and answering the
   * date-of-birth buckets as an index-only scan with `Heap Fetches: 0`.
   *
   * Asserted because the alternative is a reader-dependent regression nobody
   * would look for: one dashboard fast, the other scanning, with the same
   * function behind both.
   */
  it("answers §49's age-group card from the scoped birth-date index instead", () => {
    const { plan } = measured("a barangay's age groups");

    expect(
      indexesUsed(plan),
      withPlan(
        "a barangay reader's age-group card must narrow to their unit first",
        plan,
      ),
    ).toContain(SCOPED_AGE_GROUP_INDEX);
    expect(
      scansOf(plan, "residents"),
      withPlan("§49's age-group card must be an index-only scan", plan),
    ).toContain("Index Only Scan");
    expect(
      heapFetchesOf(plan, "residents"),
      withPlan("§49's age-group card must touch the heap not at all", plan),
    ).toBe(0);
    expectNoScan("a barangay's age groups");
  });

  for (const aggregate of ["the age groups", "a barangay's age groups"] as const) {
    it(`${aggregate} stays within §82's budget`, () => {
      expectWithinBudget(aggregate);
    });
  }
});

describe("§48's population by barangay: one index-only scan per unit (§48; #118)", () => {
  /**
   * **#124's second finding, fixed** (#118, #81).
   *
   * `residentsByBarangay` is a `LEFT JOIN` from `barangays`, so the residents'
   * whole predicate — the tenant, the actor's scope and §47's lifecycle — is
   * in the `ON` clause with both of #81's index columns bound: the tenant to
   * the context and the barangay to the row being joined. That is the shape
   * the index was built for, and the repository said so and named this ticket
   * as what would check it.
   *
   * It did not hold, for a reason invisible in the join: the chart asked for
   * `count(residents.id)`, and `id` is not in that index. One column outside
   * it is enough to cost the plan the index entirely — every entry found would
   * need a heap visit, which the planner prices above reading the table, so it
   * read the table: a hash join over a sequential scan of all 15,000 rows, and
   * then the tenant's 9,613 sorted to group four barangays. `barangay_id` is
   * `not null` and is the column the join has already matched on, so asking
   * for it answers the identical figure from the index alone.
   *
   * Four assertions, because no single one covers the conjunction: the index
   * by name, the scan being index-*only*, `Heap Fetches: 0`, and the absence
   * of a `Sort` — which is the node that carried the whole tenant into memory
   * and the one that grows with the municipality rather than with the number
   * of barangays. The outer `Sort` of §48's own "largest first" ordering is
   * over one row per barangay and is not this one, so the assertion is over
   * the *residents* side alone.
   */
  it("joins each barangay's residents from #81's index alone", () => {
    const { plan } = measured("population by barangay");

    expect(
      indexesUsed(plan),
      withPlan(
        "the join's own predicate is what #81's index is partial on, with both " +
          "of its columns bound — the plan must say so",
        plan,
      ),
    ).toContain(IN_CIRCULATION_INDEX);
    expect(
      scansOf(plan, "residents"),
      withPlan(
        "the chart must reach the residents from the index alone — asking for " +
          "a column outside it cost this plan a sequential scan of the table",
        plan,
      ),
    ).toContain("Index Only Scan");
    expect(
      heapFetchesOf(plan, "residents"),
      withPlan("the chart must touch the registry's heap not at all", plan),
    ).toBe(0);
    expect(
      indexesUsed(plan),
      withPlan("the barangays themselves are still reached by the tenant index", plan),
    ).toContain("barangays_municipality_id_idx");
    expectNoScan("population by barangay");
  });

  it("population by barangay stays within §82's budget", () => {
    expectWithinBudget("population by barangay");
  });
});

describe("§49's closed-set distributions: one index-only pass each (§39, §48, §49; #119, #125)", () => {
  /**
   * **The two figures #124 measured and #125 fixed** (#119's decision,
   * re-taken with numbers).
   *
   * `countResidentsBySex` and `countResidentsByCivilStatus` group by a column
   * nothing narrows on, and #119 read that as "no index can help": the sex
   * divides a municipality in two and the civil status into six, so there is
   * no selective predicate for an index to *answer*. #124 read the plan behind
   * that and found a sequential scan of the whole table — the tenant predicate
   * applied as a heap filter, the other municipality's 5,387 rows read and
   * discarded on every load of the card.
   *
   * Selectivity was the wrong test. An aggregate that has to read every value
   * is served by an index that **covers** it, which is the shape §40's groups
   * were fixed into one finding earlier, and
   * `residents_scoped_sex_in_circulation_idx` and its civil-status twin are
   * that shape over §39's two closed sets.
   *
   * Four properties, because no single one of them is the fix. The index by
   * name, so a plan that found some *other* way to the rows is a failure and
   * not a pass; the scan being index-**only**; `Heap Fetches: 0`, which is
   * what says the index's predicate covers the whole of the query's rather
   * than merely implying part of it (#91); and one grouped pass, which is the
   * claim #119 made about the aggregate itself — never six conditional
   * aggregates, and never a fetch of the rows to count them in the process
   * (CODING_STANDARDS 4.7).
   *
   * The fourth is written as "grouped, and over no `Sort`" rather than as one
   * strategy by name, and that is deliberate rather than loose. `Hashed` and
   * `Sorted` are both the single pass — which one the planner picks is a
   * decision about whether the index already delivers the grouped order, and
   * since the grouped column is the index's second it does, so these come back
   * `Sorted` with no hash table at all. What the assertion refuses is the two
   * things that are not a single pass: `Plain`, which is what six conditional
   * aggregates would report, and a `Sort` node under the aggregate, which is
   * the node that carries the whole municipality into memory and the one that
   * grows with it. Naming the strategy instead would be pinning a statistic.
   */
  for (const [aggregate, index] of [
    ["the sex distribution", SEX_INDEX],
    ["the civil-status distribution", CIVIL_STATUS_INDEX],
  ] as const) {
    it(`answers ${aggregate} from ${index} alone`, () => {
      const { plan } = measured(aggregate);

      expect(
        indexesUsed(plan),
        withPlan(`${aggregate} must reach #125's index for its column`, plan),
      ).toContain(index);
      expect(
        scansOf(plan, "residents"),
        withPlan(
          `${aggregate} must read the tenant's own entries and not the ` +
            "table — see this test's docstring",
          plan,
        ),
      ).toEqual(["Index Only Scan"]);
      expect(
        heapFetchesOf(plan, "residents"),
        withPlan(
          `${aggregate} must answer from the index alone: a heap fetch per ` +
            "entry is the index without the fix (#91)",
          plan,
        ),
      ).toBe(0);
      expect(
        aggregateStrategiesOf(plan),
        withPlan(
          `${aggregate} must be one *grouped* pass over those entries: ` +
            "`Plain` is what six conditional aggregates over the same rows " +
            "would report",
          plan,
        ),
      ).toEqual([expect.stringMatching(/^(Hashed|Sorted)$/)]);
      expect(
        plan.nodes.map((node) => node.nodeType),
        withPlan(
          `${aggregate} must group the entries as it reads them — a Sort ` +
            "node is the municipality carried into memory first",
          plan,
        ),
      ).not.toContain("Sort");
    });
  }

  for (const aggregate of [
    "the sex distribution",
    "the civil-status distribution",
  ] as const) {
    it(`${aggregate} stays within §82's budget`, () => {
      expectWithinBudget(aggregate);
    });
  }
});

describe("§49's barangay dashboard: the same figures, one unit's predicate (§22.1, §49, §61)", () => {
  /**
   * **The barangay-scoped aggregate, answered by the municipality-and-barangay
   * index** — #124's third acceptance criterion, and the reason #81's index
   * has a second column at all.
   *
   * §49's page is §48's widgets unchanged; what differs is that `actorScoped`
   * writes `barangay_id = <theirs>` into every predicate. Both of that index's
   * columns are then bound, and the count is answered from the index alone
   * over one unit's entries rather than the municipality's.
   */
  it("counts one barangay's population from #81's index alone", () => {
    const { plan } = measured("a barangay's total");

    expect(
      indexesUsed(plan),
      withPlan("§49's total must reach #81's partial index", plan),
    ).toContain(IN_CIRCULATION_INDEX);
    expect(
      scansOf(plan, "residents"),
      withPlan(
        "§49's total must be answerable from the index alone — the barangay is " +
          "the index's second column for exactly this plan",
        plan,
      ),
    ).toContain("Index Only Scan");
    expect(
      heapFetchesOf(plan, "residents"),
      withPlan("§49's total must touch the heap not at all", plan),
    ).toBe(0);
    expectNoScan("a barangay's total");
  });

  /**
   * **The same distribution index, one unit's entries** — and the reason
   * `barangay_id` is its last column (#125).
   *
   * §49's page is §48's widgets unchanged, so a barangay reader reaches
   * `countResidentsBySex` too, with `barangay_id` written into the predicate
   * by `actorScoped`. `(municipality_id, sex)` — the two-column shape the
   * runbook first proposed — answers the municipal card identically and
   * cannot cover this one: that reader was measured at a bitmap heap scan of
   * 297 buffers, and is 11 with the barangay carried on the entry.
   *
   * The barangay is the index's *last* column, so this is a scan of the
   * municipality's entries with one of them tested rather than a range over
   * one unit's — which is why it is 11 buffers and not the 5 a leading
   * `barangay_id` would give. That shape was measured too and took three of
   * #81's index's plans; `src/db/schema/residents.ts` argues the trade.
   *
   * Asserted for #124's reason for asserting both age-group plans: "one
   * dashboard index-only and the other visiting the heap, with the same
   * function behind both" is a regression nobody would go looking for.
   */
  it("answers §49's sex distribution from the same index, one barangay's entries", () => {
    const { plan } = measured("a barangay's sex distribution");

    expect(
      indexesUsed(plan),
      withPlan("§49's distribution must reach #125's index too", plan),
    ).toContain(SEX_INDEX);
    expect(
      scansOf(plan, "residents"),
      withPlan(
        "the barangay is that index's last column for exactly this plan",
        plan,
      ),
    ).toEqual(["Index Only Scan"]);
    expect(
      heapFetchesOf(plan, "residents"),
      withPlan("§49's distribution must touch the heap not at all", plan),
    ).toBe(0);
  });

  /**
   * **§49's puroks: the one grouping no index serves, and the decision to
   * leave it that way** (#123).
   *
   * The `GROUP BY` is `lower(trim(purok_sitio))` — a function applied to a
   * free-text column, so no ordinary index could answer it and an expression
   * index would be the only thing that could. This proof was where that
   * decision had to be taken on evidence, and the evidence is that the
   * grouping is not what costs anything: what is being grouped is *one
   * barangay's* residents, reached through #81's index, and the fold is a hash
   * aggregate over a couple of thousand rows into eleven groups.
   *
   * So the index is asserted on the row set and the scan is accepted on the
   * grouping, and an expression index on `lower(trim(purok_sitio))` is
   * deliberately not added: it would buy nothing at a barangay's size and
   * would be maintained on every registration in the municipality. The
   * aggregate is refused to any wider scope at the route
   * (`src/app/api/dashboard/authorize.ts`), which is what keeps that argument
   * true — a municipality-wide fold would be a hash aggregate over ten
   * thousand rows, and it is refused for a better reason than this one (a
   * purok name is unique only inside a barangay).
   */
  it("groups §49's puroks over one barangay's entries, reached by #81's index", () => {
    const { plan } = measured("population by purok");

    expect(
      indexesUsed(plan),
      withPlan(
        "the purok fold must be over one barangay's residents, found by index",
        plan,
      ),
    ).toContain(IN_CIRCULATION_INDEX);
    expect(
      aggregateStrategiesOf(plan),
      withPlan("the fold itself is a hash aggregate over those rows", plan),
    ).toContain("Hashed");
    expectNoScan("population by purok");
  });

  for (const aggregate of [
    "a barangay's total",
    "a barangay's sex distribution",
    "population by purok",
  ] as const) {
    it(`${aggregate} stays within §82's budget`, () => {
      expectWithinBudget(aggregate);
    });
  }
});

describe("§48's potential duplicates: §44's backlog, counted (§44, §48; #121, #125)", () => {
  /**
   * The one figure on this page whose aggregate is not `@/modules/dashboard`'s
   * and whose table is not `residents` (#121).
   *
   * `countPendingDuplicateCandidates` lives beside the queue it has to agree
   * with, and counts §44's pending pairs through both of the residents each
   * names — `pairInCirculation` and `pairWithinScope` are predicates over
   * *those* rows, so the joins are part of the answer rather than decoration.
   *
   * **What is pinned is the backlog's own access path**: the tenant and the
   * status reached by one of the two indexes that carry them, and no
   * sequential scan of any of the three tables. **What is deliberately not
   * pinned is the join shape.** The planner's choice between merging the
   * backlog against the register and looping over the pairs is a decision
   * about the ratio between them, and both are correct. Asserting one would be
   * asserting a statistic rather than a plan.
   */
  it("counts §44's pending backlog through the candidates' own index", () => {
    const { plan } = measured("potential duplicates");

    expect(
      indexesUsed(plan).filter((name) => BACKLOG_INDEXES.has(name)),
      withPlan(
        "§48's duplicates card must reach the backlog by tenant and status",
        plan,
      ),
    ).not.toHaveLength(0);
    expectNoScan("potential duplicates");
  });

  /**
   * **The pair-to-resident lookup, index-only** — #124's second finding, as
   * far as #125 could take it (§44, §47, §48, §82).
   *
   * #124 measured this card resolving each pair's two residents through
   * `residents_pkey`, which leads with `id` and is therefore not narrowed by
   * the tenant at all: the municipality, the status and `deleted_at` were
   * applied as heap filters over a deployment-wide index, twice, for one
   * integer on a dashboard. 176 buffers.
   *
   * `residents_municipality_id_id_barangay_id_active_idx` is partial on
   * exactly `pairInCirculation` and carries the `barangay_id`
   * `pairWithinScope` asks for, so both sides are answered from the tenant's
   * own active entries: 60 buffers against 176 municipally, 58 against 168
   * under §49's scope, `Heap Fetches: 0` on both.
   *
   * **What #125 did not remove is the join, and the runbook records why.**
   * The lifecycle and the barangay live on `residents`; copying them onto
   * `duplicate_candidates` would buy a cheaper count at the price of a
   * denormalisation that archive, restore, merge and every transfer would have
   * to maintain, which is the drift this figure was written to be incapable
   * of. And the shape that would scale with the *backlog* rather than with the
   * register — the nested loop #124 wondered about — was measured at 1,358
   * buffers against the merge's 60, because a pass over a compact partial
   * index is cheaper than a B-tree descent per pending pair past roughly
   * twenty of them.
   *
   * So this asserts what was fixed and nothing about the join order: the index
   * by name and no heap fetch, under both scopes. A plan that reached
   * `residents_pkey` again would fail the first; a predicate that drifted from
   * the index's would fail the second while still printing `Index Only Scan`
   * (#91).
   */
  for (const aggregate of [
    "potential duplicates",
    "a barangay's potential duplicates",
  ] as const) {
    it(`resolves ${aggregate}' pairs from the tenant's own entries`, () => {
      const { plan } = measured(aggregate);

      expect(
        indexesUsed(plan),
        withPlan(
          `${aggregate} must resolve both residents through #125's partial ` +
            "index, not through the deployment-wide primary key",
          plan,
        ),
      ).toContain(PAIR_LOOKUP_INDEX);
      expect(
        scansOf(plan, "residents"),
        withPlan(
          `${aggregate} joins both sides of every pair, and both must be ` +
            "index-only",
          plan,
        ),
      ).toEqual(["Index Only Scan", "Index Only Scan"]);
      expect(
        heapFetchesOf(plan, "residents"),
        withPlan(
          `${aggregate} must touch the register's heap not at all — see this ` +
            "test's docstring",
          plan,
        ),
      ).toBe(0);
    });
  }

  /**
   * The same card under §49's scope, which is what the third column of that
   * index is for: `pairWithinScope` adds `barangay_id` to both sides, and
   * without it on the entry that reader was back on `residents_pkey` at 168
   * buffers. The backlog's own access path is asserted separately from the
   * pair lookup above for the same reason it is asserted separately for §48's
   * card: they are two tables and two regressions.
   */
  it("counts a barangay reader's pending backlog through the same indexes", () => {
    const { plan } = measured("a barangay's potential duplicates");

    expect(
      indexesUsed(plan).filter((name) => BACKLOG_INDEXES.has(name)),
      withPlan(
        "§49's duplicates card must reach the backlog by tenant and status too",
        plan,
      ),
    ).not.toHaveLength(0);
    expectNoScan("a barangay's potential duplicates");
  });

  for (const aggregate of [
    "potential duplicates",
    "a barangay's potential duplicates",
  ] as const) {
    it(`${aggregate} stays within §82's budget`, () => {
      expectWithinBudget(aggregate);
    });
  }
});
