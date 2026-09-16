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
  type CapturedStatement,
  type QueryPlan,
} from "./helpers/query-plan";
import {
  populateRegistry,
  SCALE_AS_OF,
  SCALE_RESIDENT_COUNT,
} from "./helpers/registry-population";

/**
 * **§54's export, at §82's scale** (#131; PRD §54, §82, §83).
 *
 * #128 built the export as one statement and one string: every matching
 * resident read into an array, projected into records, concatenated into a
 * file, and only then answered. It bounded itself at fifty thousand rows
 * because that is what it could hold. #131 replaced the row *source* with a
 * cursor and the response with a stream, and this is the proof that the
 * replacement is the thing it claims to be rather than a rearrangement.
 *
 * Four claims, and the first two are the ones a comment cannot make:
 *
 * 1. **A municipality-wide export completes**, and its cost is linear in the
 *    registry rather than quadratic. That is the difference between a keyset
 *    and `OFFSET`, and it is measured here rather than argued: the last page
 *    of a ten-thousand-resident walk costs what the first one did.
 * 2. **Each page reaches an index**, by name, and the page that carries a
 *    cursor reaches the same one the page without it does. A keyset predicate
 *    the planner cannot use as an index *condition* is a filter, and a filter
 *    means page *k* walks *k* pages' worth of index — the quadratic cost with
 *    an index-shaped plan on top of it.
 * 3. **The lifecycle predicate is the registry's own.** The unfiltered export
 *    is `residentLifecycle`'s default arm, which is the predicate
 *    `residents_municipality_id_barangay_id_in_circulation_idx` is partial on
 *    (#81, #91) — so an export that had hand-written `status = 'ACTIVE'` would
 *    show here as a different plan. `tests/unit/resident-circulation.test.ts`
 *    pins the fragment's text; `tests/integration/resident-export.test.ts`
 *    pins every page's statement to that fragment; this reads what the planner
 *    did with it.
 * 4. **The figures are recorded**, so a regression says by how much.
 *
 * It runs deliberately — `pnpm test:scale`, its own Vitest project, absent
 * from `pnpm test:run` and from both workflows
 * (`tests/unit/scale-suite-boundary.test.ts`). `docs/runbooks/scale-proof.md`
 * is how to run it and what it found.
 */

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { streamResidentExport, RESIDENT_EXPORT_PAGE_SIZE } = await import(
  "@/modules/residents"
);
/**
 * The route's own composition, imported from the route's own folder.
 *
 * Reaching into `src/app` from a scale suite is unusual and is the point:
 * "the export costs 53 ms" is a claim about the *repository*, and what a
 * reader waits for is the file. The projection and the encoder are between the
 * two, and #131 made them per-row — one `csvRecord`, one `TextEncoder.encode`
 * and one `enqueue` for every resident. Measuring the rows and calling it the
 * export would leave the only part of the cost this ticket actually added
 * unmeasured.
 */
const { residentExportCsvStream } = await import(
  "@/app/api/residents/export/payload"
);
const { residentExportColumns } = await import("@/modules/reports");

/**
 * **What was measured, written down** — the figures every later run is
 * compared against (#131).
 *
 * **The worst of seven runs on one machine**, as the registry proof records
 * its own, and the figures `docs/runbooks/scale-proof.md` prints are these
 * rather than a representative run — so a reader deriving "is this twice what
 * was recorded?" from the runbook gets the budget the suite actually enforces.
 *
 * The two page figures are `EXPLAIN (ANALYZE)`'s own `Execution Time` for one
 * statement of the walk, read the same way `resident-registry-scale.test.ts`
 * reads the list's. The `walk` figures are the whole export — every statement,
 * the driver, the row mapping and the generator — for ten thousand residents,
 * which is not a statement and is therefore held to a ceiling of its own (see
 * `EXPORT_MS`).
 *
 * Moving one of these is a deliberate act with a reason attached: either the
 * query changed and this is the new normal, or it did not and the number is
 * being raised to make a failure go away.
 */
const OBSERVED = {
  "the export": { first: 2.6, later: 2.2, walk: 59 },
  "a barangay export": { first: 4.0, later: 2.3, walk: 14 },
  "a filtered export": { first: 2.8, later: 2.5, walk: 29 },
} as const;

/**
 * §82's ceiling for a **whole municipality-wide export**, in milliseconds.
 *
 * `CALL_MS` is 250 and is the right ceiling for one repository call answering
 * one page of a screen. An export is ten thousand residents in ten statements
 * with ten thousand rows mapped out of the driver, and holding it to a figure
 * sized for a page would be a budget nobody could meet honestly — the usual
 * way a suite like this gets turned off.
 *
 * Five seconds, and the number is chosen against the thing the ticket is
 * about rather than against taste: the failure #131 exists to remove is an
 * export that *does not finish* inside a serverless function's limit, which is
 * ten to sixty seconds depending on the platform. Five seconds for ten
 * thousand residents leaves the whole of §82's "tens of thousands" inside a
 * ten-second limit at the same cost per row. As with every figure here, the
 * budget that actually bites is `REGRESSION_FACTOR` times what was recorded;
 * this is the floor under it.
 */
const EXPORT_MS = 5_000;

/** §40's thresholds and the day to read them against — the population's own
 * day, imported rather than restated (see `SCALE_AS_OF`). */
const BASIS = {
  thresholds: { minorMaxAge: 17, seniorMinAge: 60 },
  asOf: SCALE_AS_OF,
} as const;

/** A second municipality's residents, which the tenant must never see — the
 * rows that make `WHERE municipality_id = $1` a predicate that *removes*
 * something. See the registry suite for the full argument. */
const OTHER_MUNICIPALITY_RESIDENT_COUNT = 5_000;

const READ = "org:resident:read";
const EXPORT = "org:report:export";
/** §51's mobile number is a permission, and it decides whether the export
 * *selects* the column (`mobileNumberPermitted`). Held here so the measured
 * export is the wider of the two projections. */
const CONTACT = "org:resident:contact:read";

let municipalityId = "";
let barangayIds: string[] = [];
let context: ScopedRequestContext;
let barangayContext: ScopedRequestContext;

type MeasuredExport = keyof typeof OBSERVED;

/** One measured export: the plan of its first statement and of a later one,
 * how many statements the whole walk took, how long it took, and how many
 * residents it yielded. */
type Measurement = {
  readonly label: MeasuredExport;
  readonly first: QueryPlan;
  readonly later: QueryPlan;
  readonly pages: number;
  readonly walkMs: number;
  readonly rows: number;
};

const measurements = new Map<MeasuredExport, Measurement>();

/** The whole municipality-wide export encoded to bytes: how long, and how
 * many. Measured once beside the plans — see `FILE` and the `it` that reads
 * it. */
let file = { ms: 0, bytes: 0, records: 0 };

/**
 * What the encoded file was recorded at, in milliseconds, and what §82 will
 * tolerate.
 *
 * #131 encodes one CSV record per stream chunk rather than accumulating, which
 * is what makes a slow row source deliver bytes as it produces them rather
 * than a buffer at a time — and which costs a `TextEncoder.encode` and an
 * `enqueue` per resident. Whether that cost matters is a question with a
 * number, and this is the number: it is the whole file, from the first
 * statement to the last byte, including the walk above.
 *
 * The ceiling is `EXPORT_MS` for the walk's reason, and the recorded figure is
 * what the budget is actually derived from.
 */
const FILE_OBSERVED = 83;

function measured(label: MeasuredExport): Measurement {
  const measurement = measurements.get(label);

  if (measurement === undefined) {
    throw new Error(`${label} was not measured`);
  }

  return measurement;
}

type ListQuery = Parameters<typeof streamResidentExport>[2];

const WHOLE_REGISTRY = {
  // The window the *list* would have used, present and ignored: §54's file is
  // the whole filtered set, and `streamResidentExport` argues why dropping it
  // cannot widen anything.
  limit: 20,
  offset: 0,
  sort: "name",
  direction: "asc",
} as const satisfies Partial<ListQuery>;

/**
 * Drive one export to the end, and answer how many residents it yielded.
 *
 * Drained rather than sampled, because the claim is that the export
 * *completes*: a measurement that read the first page would be a measurement
 * of #128's export with extra steps.
 */
async function drain(query: ListQuery, as: ScopedRequestContext): Promise<number> {
  let rows = 0;

  for await (const row of streamResidentExport(as, db, query, BASIS)) {
    // Read a field, so nothing about this loop can be optimised into not
    // materialising the row the way a real consumer does.
    if (row.residentCode !== "") rows += 1;
  }

  return rows;
}

/**
 * One export, driven through the repository, explained and timed.
 *
 * The order matters. The statements are captured from a real walk, so they are
 * the repository's; the first of them and a later one are explained with their
 * parameters bound, so each plan is the plan for those values; and only then
 * is the whole walk timed repeatedly, so the timing is of warm plans rather
 * than of the first parse.
 *
 * **"A later one" is the second page and not the last.** The last page of a
 * walk is short and its plan is a plan for a `LIMIT` the planner knows will
 * not be filled; the second is a full page carrying a cursor, which is the
 * statement the export spends almost all of its time in.
 */
async function measure(
  label: MeasuredExport,
  query: ListQuery,
  as: ScopedRequestContext = context,
): Promise<void> {
  const { result, statements } = await statementsDuring(db, () => drain(query, as));
  const pages = statements.filter(
    (statement: CapturedStatement) =>
      statement.text.includes('from "residents"') && statement.text.includes('"resident_code"'),
  );

  expect(pages.length, `${label}: the export sent no page-of-rows statement`).toBeGreaterThan(0);
  expect(
    pages.length,
    `${label}: the export fitted in one statement, so there is no cursor to measure`,
  ).toBeGreaterThan(1);

  const samples: number[] = [];

  for (let run = 0; run < WARMUPS + SAMPLES; run += 1) {
    const started = performance.now();

    await drain(query, as);

    if (run >= WARMUPS) {
      samples.push(performance.now() - started);
    }
  }

  measurements.set(label, {
    label,
    first: await explain(db, pages[0]!),
    later: await explain(db, pages[1]!),
    pages: pages.length,
    walkMs: median(samples),
    rows: result,
  });
}

/** §82's budget for one export, as three assertions over the figures recorded
 * for it. */
function expectWithinBudget(label: MeasuredExport): void {
  const measurement = measured(label);
  const observed = OBSERVED[label];
  const check = (
    what: string,
    actualMs: number,
    observedMs: number,
    ceilingMs: number,
  ) => {
    const budget = budgetFor(observedMs, ceilingMs);

    expect(
      actualMs,
      `${label}: ${what} took ${actualMs.toFixed(2)} ms against a budget of ${budget.toFixed(2)} ms ` +
        `(recorded at ${observedMs} ms; the budget is ${REGRESSION_FACTOR}x that, capped at ${ceilingMs} ms)`,
    ).toBeLessThan(budget);
  };

  check("the first page", measurement.first.executionMs, observed.first, DATABASE_MS);
  check("a cursor-bearing page", measurement.later.executionMs, observed.later, DATABASE_MS);
  check("the whole walk", measurement.walkMs, observed.walk, EXPORT_MS);
}

/**
 * The municipality-wide export driven all the way to bytes, through the
 * route's own projection and §54's encoder.
 *
 * Everything the reader waits for and nothing they do not: the cursor's ten
 * statements, `residentExportRecord`'s per-row rendering of §40's labels, the
 * RFC 4180 encoding, and the `TextEncoder` — but not HTTP, which is not this
 * suite's to measure.
 */
async function measureFile(): Promise<void> {
  const columns = residentExportColumns(context);
  const run = async () => {
    const stream = residentExportCsvStream(
      streamResidentExport(context, db, { ...WHOLE_REGISTRY }, BASIS),
      { columns, basis: BASIS },
    );
    const reader = stream.getReader();
    let bytes = 0;
    let records = 0;

    for (;;) {
      const next = await reader.read();

      if (next.done === true) break;

      bytes += next.value.byteLength;
      records += 1;
    }

    return { bytes, records };
  };

  const samples: number[] = [];
  let last = { bytes: 0, records: 0 };

  for (let attempt = 0; attempt < WARMUPS + SAMPLES; attempt += 1) {
    const started = performance.now();

    last = await run();

    if (attempt >= WARMUPS) {
      samples.push(performance.now() - started);
    }
  }

  file = { ms: median(samples), ...last };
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

  /** A municipal employee's context, built directly rather than resolved from
   * a request, as the registry suite builds one — and holding §21.3's export
   * grant, because that is who §54 describes. */
  context = {
    municipalityId,
    clerkUserId: "user_2scaleexport",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: "org:municipal_employee",
    permissions: [READ, EXPORT, CONTACT],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "0192f0c9-0000-7000-8000-000000000831",
    ipAddress: null,
    userAgent: null,
  };
  barangayContext = {
    ...context,
    clerkUserId: "user_2scaleexportbarangay",
    actorRole: "org:barangay_employee",
    scope: { kind: "BARANGAY", barangayId: barangayIds[0]! },
  };

  await measure("the export", { ...WHOLE_REGISTRY });
  await measureFile();
  await measure("a barangay export", { ...WHOLE_REGISTRY }, barangayContext);
  await measure(
    "a filtered export",
    { ...WHOLE_REGISTRY, sex: "FEMALE", status: "ACTIVE" },
  );
}, 600_000);

afterAll(async () => {
  if (measurements.size > 0) {
    console.info(
      [
        "",
        `export scale proof — ${SCALE_RESIDENT_COUNT} residents in the tenant, ${OTHER_MUNICIPALITY_RESIDENT_COUNT} outside it, ${RESIDENT_EXPORT_PAGE_SIZE} per page`,
        ...[...measurements.values()].flatMap((measurement) => [
          `  ${measurement.label} — ${measurement.rows} rows in ${measurement.pages} statements, ${measurement.walkMs.toFixed(0)} ms per whole export (recorded at ${OBSERVED[measurement.label].walk})`,
          `    first page   ${measurement.first.executionMs.toFixed(2)} ms (recorded at ${OBSERVED[measurement.label].first})  ${indexesUsed(measurement.first).join(", ") || "no index"}`,
          `    cursor page  ${measurement.later.executionMs.toFixed(2)} ms (recorded at ${OBSERVED[measurement.label].later})  ${indexesUsed(measurement.later).join(", ") || "no index"}`,
        ]),
        `  the encoded file — ${file.records} chunks, ${(file.bytes / 1024).toFixed(0)} KiB, ${file.ms.toFixed(0)} ms (recorded at ${FILE_OBSERVED})`,
      ].join("\n"),
    );
  }

  await closeClient(db);
});

describe("a municipality-wide export completes (§54, §82; #131)", () => {
  it("yields every circulating resident of the tenant and none of the other municipality's", () => {
    const whole = measured("the export");

    // Every resident in circulation: §47's archived and §44's merged are out,
    // which is a few per cent of the population and no more.
    expect(whole.rows).toBeGreaterThan(SCALE_RESIDENT_COUNT * 0.9);
    expect(whole.rows).toBeLessThan(SCALE_RESIDENT_COUNT);
    // Ten statements and a short eleventh, rather than one the process has to
    // hold: the whole of what #131 changed about the row source.
    expect(whole.pages).toBe(
      Math.floor(whole.rows / RESIDENT_EXPORT_PAGE_SIZE) + 1,
    );
  });

  it("stays within §82's budget", () => {
    expectWithinBudget("the export");
  });

  /**
   * **The file, and not only the rows** — what the per-record chunking costs,
   * measured rather than argued about.
   *
   * `csvDocumentStream` enqueues one chunk per resident, which is what lets a
   * slow row source deliver bytes as it produces them instead of a buffer at a
   * time. The obvious objection is the one this assertion answers: ten
   * thousand residents is ten thousand `TextEncoder.encode` calls and ten
   * thousand enqueues, and if that dominated, the streaming would have been
   * bought with the reader's time.
   *
   * One chunk per resident plus the header, and the budget is on the whole
   * thing — the ten statements, §40's per-row labels, the RFC 4180 encoding
   * and the encoder. HTTP is not in it; that is not this suite's to measure.
   */
  it("encodes the whole file within §82's budget", () => {
    const whole = measured("the export");
    const budget = budgetFor(FILE_OBSERVED, EXPORT_MS);

    // One chunk per resident and one for the mark and the header.
    expect(file.records).toBe(whole.rows + 1);
    expect(file.bytes).toBeGreaterThan(0);
    expect(
      file.ms,
      `the encoded file took ${file.ms.toFixed(0)} ms against a budget of ${budget.toFixed(0)} ms ` +
        `(recorded at ${FILE_OBSERVED} ms; the budget is ${REGRESSION_FACTOR}x that, capped at ${EXPORT_MS} ms). ` +
        `The rows alone were ${whole.walkMs.toFixed(0)} ms, so the projection and the encoder are the difference.`,
    ).toBeLessThan(budget);
  });
});

describe("the pages of the walk (§82, §83; #131)", () => {
  it.each(["the export", "a barangay export", "a filtered export"] as const)(
    "%s reaches an index on its first page and on a cursor-bearing one",
    (label) => {
      const measurement = measured(label);

      for (const [which, plan] of [
        ["the first page", measurement.first],
        ["a cursor-bearing page", measurement.later],
      ] as const) {
        expect(
          scansOf(plan, "residents"),
          withPlan(`${which} must not scan the registry`, plan),
        ).not.toContain("Seq Scan");
        expect(
          indexesUsed(plan),
          withPlan(`${which} must reach an index by name`, plan),
        ).not.toHaveLength(0);
      }
    },
  );

  /**
   * **The claim the keyset exists to make, and the one most easily lost.**
   *
   * A cursor-bearing page is the *same plan* as the first page — the same
   * index, the same scan type. That is what says the keyset arrived as an
   * index *condition* rather than as a filter: a filter would leave the scan
   * starting at the beginning of the tenant's entries and skipping its way to
   * the cursor, so page `k` would read `k` pages' worth of index and the walk
   * would be quadratic while every plan still named an index.
   *
   * The redundant leading bound in `residentsAfterCursor` is what buys this,
   * and this is the assertion that says it is still being bought.
   */
  it.each(["the export", "a barangay export", "a filtered export"] as const)(
    "%s plans a cursor-bearing page exactly as it plans the first",
    (label) => {
      const measurement = measured(label);

      expect(
        indexesUsed(measurement.later),
        withPlan(
          "a cursor page that reached a different index has stopped resuming " +
            "and started filtering",
          measurement.later,
        ),
      ).toEqual(indexesUsed(measurement.first));
      expect(
        scansOf(measurement.later, "residents"),
        withPlan("and the same scan type over the registry", measurement.later),
      ).toEqual(scansOf(measurement.first, "residents"));
    },
  );

  /**
   * The walk is linear in the registry, not quadratic in the page count.
   *
   * The measurement is the one `OFFSET` paging cannot pass: a later page costs
   * what the first page cost. With `OFFSET` the database finds and discards
   * every earlier row before answering, so the tenth page of a ten-page walk
   * costs ten times the first — an export that finishes, on a plan that names
   * an index, and grows with the square of the registry.
   *
   * An order of magnitude of headroom, for the reason `REGRESSION_FACTOR` is
   * one: what this catches is a keyset that has become a filter, which is a
   * factor of the page count and not a factor of scheduling noise.
   */
  it.each(["the export", "a barangay export", "a filtered export"] as const)(
    "%s costs no more for a later page than for the first",
    (label) => {
      const measurement = measured(label);

      expect(
        measurement.later.executionMs,
        withPlan(
          `a cursor page took ${measurement.later.executionMs.toFixed(2)} ms against ` +
            `${measurement.first.executionMs.toFixed(2)} ms for the first — ` +
            "paging that grows with the page number is `OFFSET` paging by another name",
          measurement.later,
        ),
      ).toBeLessThan(Math.max(measurement.first.executionMs, 1) * REGRESSION_FACTOR);
    },
  );
});

describe("the paging walks the registry's own lifecycle predicate (§47, §50; #81, #91)", () => {
  /**
   * **The municipality-wide export is ordered into its plan, not filtered into
   * it** — recorded because it is what the measurement actually found.
   *
   * §54's whole-registry export is `ORDER BY last_name, first_name, id` over a
   * predicate that admits almost the entire tenant, so the planner walks
   * `residents_last_name_idx` in order and tests the tenant and the lifecycle
   * from the heap as it goes. That is the same plan §50's *page* gets and it
   * is the right one: there is no index whose leading columns are the
   * predicate *and* whose order is the answer's, and building one would be an
   * index for a report that runs occasionally.
   *
   * It is stated here because of what it means for the claim below. A
   * municipality-wide export would reach this index whatever its lifecycle
   * clause said, so it is **not** where a hand-written `status = 'ACTIVE'`
   * would show up. The barangay export is.
   */
  it("walks §83's surname index for a municipality-wide file", () => {
    const whole = measured("the export");

    for (const plan of [whole.first, whole.later]) {
      expect(
        indexesUsed(plan),
        withPlan("the whole-registry export is ordered through the surname index", plan),
      ).toContain("residents_last_name_idx");
    }
  });

  /**
   * **#80's finding, and where an export can still lose to it.**
   *
   * A barangay-scoped export's predicate is `actorScoped`'s tenant and
   * barangay *and* `residentLifecycle`'s default arm, which together are
   * exactly what `residents_municipality_id_barangay_id_in_circulation_idx` is
   * partial on (#81, realigned by #91) — narrow enough that the planner
   * prefers finding the rows through it and sorting them to walking the
   * surname index across the whole tenant. So this is the plan that depends on
   * the lifecycle predicate being the registry's own: an export that had
   * hand-written `status = 'ACTIVE' and deleted_at is null` would answer the
   * same residents and would show here as a different index or as none, with
   * nothing in the pull-request gate failing. That is the regression #80 found
   * and #91 was landed to prevent.
   *
   * It is also the half of #81's index nothing else walks the whole of: the
   * second column exists for a barangay-scoped reader, and a page of twenty
   * never leaves the first thousand entries.
   *
   * The plan is deliberately **not** asserted to be index-*only*. The export
   * selects §50's seven columns and a contact detail, none of which an index
   * over `(municipality_id, barangay_id)` carries, so the heap is visited by
   * definition — `heapFetchesOf` answers `null` because no scan of `residents`
   * was index-only at all. A count can be index-only and a row read cannot,
   * and demanding it of both is how an assertion ends up asking for something
   * no plan can deliver.
   */
  it("reaches #81's partial index when the actor's scope is a barangay", () => {
    const barangay = measured("a barangay export");

    for (const [which, plan] of [
      ["the first page", barangay.first],
      ["a cursor-bearing page", barangay.later],
    ] as const) {
      expect(
        indexesUsed(plan),
        withPlan(
          `${which} of a barangay export must reach the index partial on the ` +
            "registry's own lifecycle predicate",
          plan,
        ),
      ).toContain("residents_municipality_id_barangay_id_in_circulation_idx");
      // The heap is visited because the export selects columns no index
      // carries; what matters is that the rows were *found* through the index.
      expect(
        heapFetchesOf(plan, "residents"),
        withPlan(`${which} is a row read and not a count`, plan),
      ).toBeNull();
    }
  });
});
