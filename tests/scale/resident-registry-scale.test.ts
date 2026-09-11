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
 * §82's budget, in milliseconds, as this proof reads it.
 *
 * §82 asks for "tens of thousands" and "hundreds of thousands" of residents
 * and names no number, so a number has to be chosen and defended here. These
 * are it, and they are deliberately **loose**: the assertion that catches a
 * regression is the one that names the index, and a timing on a developer's
 * machine — shared with a browser, a dev server and whatever else — is the
 * wrong instrument for a few milliseconds. What a budget catches is the
 * order-of-magnitude change that a lost index actually is: the search losing
 * its GIN indexes was measured at six times its plan, not at a few per cent.
 *
 * Two budgets rather than one, because they answer different questions:
 *
 * `DATABASE_MS` is `EXPLAIN (ANALYZE)`'s own `Execution Time` for one
 * statement — the database's share alone, with the driver, the pool and
 * drizzle excluded. It is the figure a plan change moves.
 *
 * `CALL_MS` is the wall clock of the whole `listResidents` call, which is both
 * statements (they run concurrently), the driver and the row mapping. It is
 * what a page actually waits for, and the only one of the two a reader would
 * recognise.
 */
const DATABASE_MS = 50;
const CALL_MS = 250;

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

/** §40's thresholds and the day to read them against, fixed rather than
 * `today`: the population's dates of birth are drawn back from this day, so
 * fixing it is what makes "the senior citizens of Poblacion" the same set of
 * residents on every run. */
const BASIS = {
  thresholds: { minorMaxAge: 17, seniorMinAge: 60 },
  asOf: "2026-01-15",
} as const;

/**
 * The foil: a second municipality's residents, which the tenant must never
 * see.
 *
 * Half the size of the tenant's own population and not a token handful,
 * because its job is to make `WHERE municipality_id = $1` a predicate that
 * *removes* something. In a table where every row belongs to the tenant, a
 * query that had quietly stopped applying the tenant predicate would return
 * the same rows, take the same time and produce the same plan. It is also what
 * makes finding 1 visible: the sequential scan that counts the tenant's
 * residents reads the foil's rows too.
 */
const FOIL_RESIDENT_COUNT = 5_000;

const READ = "org:resident:read";
/** §51's mobile-number path is a permission (`mobileNumberSearchable`). Held
 * here so the search measured is the whole search rather than the half a
 * reader without it gets. */
const CONTACT = "org:resident:contact:read";

let municipalityId = "";
let barangayIds: string[] = [];
let context: ScopedRequestContext;

/** One measured query: its plans, its figures, and the budget each was held
 * to. Collected as the suite runs and printed by `afterAll`. */
type Measurement = {
  readonly label: string;
  readonly rows: QueryPlan;
  readonly total: QueryPlan;
  readonly callMs: number;
  readonly matched: number;
};

const measurements: Measurement[] = [];

type ListQuery = Parameters<typeof listResidents>[2];

const FIRST_PAGE = {
  limit: 20,
  offset: 0,
  sort: "name",
  direction: "asc",
} as const satisfies Partial<ListQuery>;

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
async function measure(label: string, query: ListQuery): Promise<Measurement> {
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

  const measured: number[] = [];

  for (let run = 0; run < WARMUPS + SAMPLES; run += 1) {
    const started = performance.now();

    await listResidents(context, db, query, BASIS);

    if (run >= WARMUPS) {
      measured.push(performance.now() - started);
    }
  }

  const measurement: Measurement = {
    label,
    rows: await explain(db, rows!),
    total: await explain(db, total!),
    callMs: median(measured),
    matched: result.total,
  };

  measurements.push(measurement);

  return measurement;
}

/** A failure worth reading: the claim, then the plan PostgreSQL printed. */
function withPlan(claim: string, plan: QueryPlan): string {
  return `${claim}\n\n${plan.text}`;
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters} cascade`,
  );
  await seed(db);

  const [tenant, foil] = DEMO_MUNICIPALITIES;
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

  const foilId = await idOf(foil!.municipality.psgcCode);

  await populateRegistry(db, {
    municipalityId,
    barangayIds,
    count: SCALE_RESIDENT_COUNT,
  });
  await populateRegistry(db, {
    municipalityId: foilId,
    barangayIds: await barangaysOf(foilId),
    count: FOIL_RESIDENT_COUNT,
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
}, 300_000);

afterAll(async () => {
  if (measurements.length > 0) {
    /*
      The figures, printed. The assertions already carry each budget, so this
      is not how a regression is caught — it is how the run is *read*: six
      plans and their execution times, next to each other, is what tells
      somebody changing an index whether they moved anything.
    */
    console.info(
      [
        "",
        `registry scale proof — ${SCALE_RESIDENT_COUNT} residents in the tenant, ${FOIL_RESIDENT_COUNT} outside it`,
        ...measurements.flatMap((measurement) => [
          `  ${measurement.label} (${measurement.matched} matched, ${measurement.callMs.toFixed(1)} ms per call, budget ${CALL_MS})`,
          `    rows   ${measurement.rows.executionMs.toFixed(2)} ms  ${indexesUsed(measurement.rows).join(", ") || "no index"}`,
          `    total  ${measurement.total.executionMs.toFixed(2)} ms  ${indexesUsed(measurement.total).join(", ") || "no index"}`,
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

    expect(counted!.all_rows).toBe(SCALE_RESIDENT_COUNT + FOIL_RESIDENT_COUNT);
  });
});

describe("the list: one page of the registry (§50, §82)", () => {
  it("reaches the page through §83's last_name index, and the total does not", async () => {
    const measured = await measure("the list", { ...FIRST_PAGE });

    // Every active resident of the tenant, and none of the foil's.
    expect(measured.matched).toBeGreaterThan(SCALE_RESIDENT_COUNT * 0.9);
    expect(measured.matched).toBeLessThan(SCALE_RESIDENT_COUNT);

    /*
      §83 asks for an index on `last_name` on its own, and this is what it is
      for. The page is `ORDER BY last_name, first_name, id LIMIT 20`, so
      walking the index in order and stopping after twenty matching rows beats
      matching every row and sorting them — and the plan says so by name.
    */
    expect(
      indexesUsed(measured.rows),
      withPlan("the page of rows must reach §83's last_name index", measured.rows),
    ).toContain("residents_last_name_idx");
    expect(
      scansOf(measured.rows, "residents"),
      withPlan("the page of rows must not scan the registry", measured.rows),
    ).not.toContain("Seq Scan");

    /**
     * **#80's finding, pinned rather than fixed.**
     *
     * The total over an unfiltered list is a sequential scan of the whole
     * `residents` table — not of the tenant's slice of it — and no index §83
     * names avoids it: `residents_municipality_id_status_idx` can find the
     * tenant's rows by its leading column, but `deleted_at` is not in it, so
     * every one of them needs a heap visit and the planner is right to read
     * the table instead. An index-only scan is impossible for the same reason.
     *
     * It is asserted *positively* so the finding cannot quietly stop being
     * true: an index that fixed it would fail here, which is the signal to
     * update this proof and the runbook rather than to discover months later
     * that nobody measured it again. `docs/runbooks/scale-proof.md` has the
     * two ways out and why neither is #80's to take.
     */
    expect(
      scansOf(measured.total, "residents"),
      withPlan(
        "the unfiltered total is #80's finding: a sequential scan of the whole table. " +
          "If this now uses an index, the finding is fixed — update the runbook and this test.",
        measured.total,
      ),
    ).toContain("Seq Scan");
  });

  it("stays within §82's budget", async () => {
    const [measured] = measurements.filter((m) => m.label === "the list");

    expect(
      measured!.rows.executionMs,
      `the page of rows took ${measured!.rows.executionMs.toFixed(2)} ms against a ${DATABASE_MS} ms budget`,
    ).toBeLessThan(DATABASE_MS);
    expect(
      measured!.total.executionMs,
      `the total took ${measured!.total.executionMs.toFixed(2)} ms against a ${DATABASE_MS} ms budget`,
    ).toBeLessThan(DATABASE_MS);
    expect(
      measured!.callMs,
      `the call took ${measured!.callMs.toFixed(1)} ms against a ${CALL_MS} ms budget`,
    ).toBeLessThan(CALL_MS);
  });
});

describe("a search: §51's one box (§51, §82)", () => {
  /*
    A surname the population holds in quantity and an address fragment at
    once — "dela cruz" is a name and "Cruz" is not a street, so the name branch
    matches hundreds of rows and the address branch matches none. Both branches
    still have to be *asked*, which is what makes this the measurement of the
    `BitmapOr` rather than of one GIN index: an `or` whose second branch had no
    index would be the whole tenant scanned however good the first one is (#78).
  */
  const TERM = "dela cruz";

  it("reaches both pg_trgm GIN indexes, on the rows and on the total", async () => {
    const measured = await measure("a search", { ...FIRST_PAGE, q: TERM });

    // A search, not a list: it matched a small fraction of the registry.
    expect(measured.matched).toBeGreaterThan(0);
    expect(measured.matched).toBeLessThan(SCALE_RESIDENT_COUNT / 10);

    for (const plan of [measured.rows, measured.total]) {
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
    const [measured] = measurements.filter((m) => m.label === "a search");

    expect(
      measured!.rows.executionMs,
      `the page of rows took ${measured!.rows.executionMs.toFixed(2)} ms against a ${DATABASE_MS} ms budget`,
    ).toBeLessThan(DATABASE_MS);
    expect(
      measured!.total.executionMs,
      `the total took ${measured!.total.executionMs.toFixed(2)} ms against a ${DATABASE_MS} ms budget`,
    ).toBeLessThan(DATABASE_MS);
    expect(
      measured!.callMs,
      `the call took ${measured!.callMs.toFixed(1)} ms against a ${CALL_MS} ms budget`,
    ).toBeLessThan(CALL_MS);
  });
});

describe("a filtered page: §52's filters together (§52, §82)", () => {
  it("reaches §83's composite tenant index, and no filter costs a scan", async () => {
    const measured = await measure("a filtered page", {
      ...FIRST_PAGE,
      barangayId: barangayIds[1],
      ageGroup: "SENIOR",
      sex: "FEMALE",
      status: "ACTIVE",
    });

    expect(measured.matched).toBeGreaterThan(0);
    expect(measured.matched).toBeLessThan(SCALE_RESIDENT_COUNT / 10);

    /*
      §83's `(municipality_id, barangay_id)`, by name. It serves the total,
      where the whole filtered set has to be found; the page of rows reaches
      the same rows through the ordering index instead, because `LIMIT 20` over
      an already-ordered index stops after twenty and never has to find the
      rest. Both are asserted, each for what it actually does — asserting the
      composite on the page of rows would be asserting a worse plan.
    */
    expect(
      indexesUsed(measured.total),
      withPlan("the filtered total must reach §83's composite tenant index", measured.total),
    ).toContain("residents_municipality_id_barangay_id_idx");
    expect(
      indexesUsed(measured.rows),
      withPlan("the filtered page must reach an index for its order", measured.rows),
    ).toContain("residents_last_name_idx");

    for (const plan of [measured.rows, measured.total]) {
      expect(
        scansOf(plan, "residents"),
        withPlan("no filter may cost a scan of the registry", plan),
      ).not.toContain("Seq Scan");
    }
  });

  it("stays within §82's budget", () => {
    const [measured] = measurements.filter((m) => m.label === "a filtered page");

    expect(
      measured!.rows.executionMs,
      `the page of rows took ${measured!.rows.executionMs.toFixed(2)} ms against a ${DATABASE_MS} ms budget`,
    ).toBeLessThan(DATABASE_MS);
    expect(
      measured!.total.executionMs,
      `the total took ${measured!.total.executionMs.toFixed(2)} ms against a ${DATABASE_MS} ms budget`,
    ).toBeLessThan(DATABASE_MS);
    expect(
      measured!.callMs,
      `the call took ${measured!.callMs.toFixed(1)} ms against a ${CALL_MS} ms budget`,
    ).toBeLessThan(CALL_MS);
  });
});
