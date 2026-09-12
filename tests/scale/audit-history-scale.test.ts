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
  auditSubjectId,
  populateAuditTrail,
  SCALE_AUDIT_ENTITY_COUNT,
  SCALE_AUDIT_ENTRY_COUNT,
} from "./helpers/audit-trail-population";

/**
 * **§83's per-entity index, proved rather than asserted** (ticket 105, PRD
 * §46, §82, §83).
 *
 * The acceptance criterion is that "the lookup is served by an index on the
 * municipality and the entity rather than by scanning the tenant's trail", and
 * that is a claim about the *planner*. Nothing in the integration suite could
 * demonstrate it: a few dozen rows are a sequential scan whatever the indexes
 * say, and the planner is right to read them all.
 *
 * The three claims are `../resident-registry-scale.test.ts`'s, for its
 * reasons:
 *
 * 1. **The plan names the index.** Asserted by name and not by the absence of
 *    `Seq Scan`, because "no sequential scan" is also true of a plan that
 *    reached the rows through the wrong index and of one that sorted the
 *    record's whole trail afterwards.
 * 2. **The query is the repository's own.** The statements explained below
 *    were read off `pg`'s entry point during a real `listEntityAuditLogs`
 *    call, so a plan here cannot be a plan for a query written to look good.
 * 3. **The figures are recorded**, so a regression says by how much.
 *
 * **`ANALYZE` before anything is read**, which is the runbook's own finding
 * applied to a second table: a bulk load leaves the planner's statistics
 * describing an empty relation, and a plan read before the statistics catch up
 * is a plan for a table PostgreSQL thinks is small
 * (`docs/runbooks/scale-proof.md`).
 *
 * It runs deliberately — `pnpm test:scale`, absent from `pnpm test:run` and
 * from both workflows, kept out by `tests/unit/scale-suite-boundary.test.ts`.
 */

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { listEntityAuditLogs } = await import("@/modules/audit");

/**
 * §82's ceiling for one statement, in milliseconds, and the wall clock of the
 * whole call — `../resident-registry-scale.test.ts`'s two figures, read the
 * same way. These are the floor under the budget; `OBSERVED` is what makes it
 * bite.
 */
const DATABASE_MS = 50;
const CALL_MS = 250;

/**
 * **What was measured, written down.**
 *
 * Taken from `EXPLAIN (ANALYZE)`'s own `Execution Time` on a local Postgres 16
 * container, over a hundred thousand entries in the tenant and fifty thousand
 * outside it, worst of several runs. Moving one of these is a deliberate act
 * with a reason attached: either the query changed and this is the new normal,
 * or it did not and the number is being raised to make a failure go away.
 */
const OBSERVED = {
  "a record's history": { rows: 0.1, total: 0.2, call: 1.0 },
} as const;

const REGRESSION_FACTOR = 10;
const JITTER_FLOOR_MS = 5;

function budgetFor(observedMs: number, ceilingMs: number): number {
  return Math.min(Math.max(observedMs * REGRESSION_FACTOR, JITTER_FLOOR_MS), ceilingMs);
}

const WARMUPS = 3;
const SAMPLES = 9;

/**
 * The index this ticket added, named rather than inferred.
 *
 * `audit_logs_entity_idx` — the `(entity_type, entity_id)` index it replaced —
 * is deliberately not in this set: it no longer exists, and a plan that named
 * it would mean the migration had not run.
 */
const ENTITY_INDEX = "audit_logs_municipality_entity_idx";

/**
 * A second municipality's trail, which the tenant must never read.
 *
 * Half the size of the tenant's own and not a token handful, because its job
 * is to make `WHERE municipality_id = $1` a predicate that *removes*
 * something: in a table where every row belongs to the tenant, a query that
 * had quietly stopped applying it would return the same rows, take the same
 * time and produce the same plan (§15, §61, CODING_STANDARDS 1.2).
 */
const OTHER_MUNICIPALITY_ENTRY_COUNT = 50_000;
const OTHER_SEED = "other";

const READ = "org:audit:read";

let municipalityId = "";
let barangayIds: string[] = [];
let subjectId = "";
let context: ScopedRequestContext;
let barangayContext: ScopedRequestContext;

type Measurement = {
  readonly rows: QueryPlan;
  readonly total: QueryPlan;
  readonly callMs: number;
  readonly matched: number;
};

const measurements = new Map<keyof typeof OBSERVED, Measurement>();

function measured(query: keyof typeof OBSERVED): Measurement {
  const measurement = measurements.get(query);

  if (measurement === undefined) {
    throw new Error(`${query} was not measured`);
  }

  return measurement;
}

function median(values: readonly number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

const FIRST_PAGE = { limit: 20, offset: 0 } as const;

/** The subject of every lookup below — §46's resident, as the tuple names it. */
const RESIDENT = "resident" as const;

/** One query, driven through the repository, explained and timed — the order
 * `../resident-registry-scale.test.ts` explains. */
async function measure(
  label: keyof typeof OBSERVED,
  as: ScopedRequestContext = context,
): Promise<void> {
  const subject = { entityType: RESIDENT, entityId: subjectId };
  const { result, statements } = await statementsDuring(db, () =>
    listEntityAuditLogs(as, db, subject, FIRST_PAGE),
  );

  const overAudit = statements.filter((statement) =>
    statement.text.includes('from "audit_logs"'),
  );
  /*
    The page of rows and the total, told apart by what they select rather than
    by the order they were sent in: they are issued concurrently
    (`Promise.all` in `listEntityAuditLogs`), so nothing guarantees which the
    driver saw first.
  */
  const rows = overAudit.find((statement) => statement.text.includes('"correlation_id"'));
  const total = overAudit.find((statement) => statement.text.includes("count("));

  expect(rows, `${label}: no page-of-rows statement was sent`).toBeDefined();
  expect(total, `${label}: no total statement was sent`).toBeDefined();

  const samples: number[] = [];

  for (let run = 0; run < WARMUPS + SAMPLES; run += 1) {
    const started = performance.now();

    await listEntityAuditLogs(as, db, subject, FIRST_PAGE);

    if (run >= WARMUPS) {
      samples.push(performance.now() - started);
    }
  }

  measurements.set(label, {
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
  subjectId = auditSubjectId(0);

  const otherId = await idOf(other!.municipality.psgcCode);

  await populateAuditTrail(db, { municipalityId, barangayIds });
  await populateAuditTrail(db, {
    municipalityId: otherId,
    barangayIds: await barangaysOf(otherId),
    count: OTHER_MUNICIPALITY_ENTRY_COUNT,
    seed: OTHER_SEED,
  });

  /*
    The runbook's second finding, applied here rather than rediscovered: a bulk
    load leaves the planner describing an empty table, so every plan read
    before this is a plan for a relation PostgreSQL thinks has no rows.
    `ANALYZE` and not `VACUUM ANALYZE` — nothing here has been deleted or
    updated, so there is no dead tuple to reclaim and no visibility map to
    rebuild.
  */
  await db.execute(sql`analyze audit_logs`);

  /**
   * A municipal employee's context, built directly rather than resolved from a
   * request, as `../resident-registry-scale.test.ts` builds one: the subject
   * is the query the repository sends, and the pipeline that would resolve
   * this context is exercised at the route seam by
   * `tests/integration/resident-history.test.ts`.
   */
  context = {
    municipalityId,
    clerkUserId: "user_2scale",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: "org:municipal_employee",
    permissions: [READ],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "0192f0c9-0000-7000-8000-000000000105",
    ipAddress: null,
    userAgent: null,
  };
  /** The same record read by a barangay administrator, whose scope narrows
   * *which record they may open* and not which of its entries they are shown —
   * see the assertion below. */
  barangayContext = {
    ...context,
    clerkUserId: "user_2scalebarangay",
    actorRole: "org:barangay_admin",
    scope: { kind: "BARANGAY", barangayId: barangayIds[0]! },
  };

  await measure("a record's history");
}, 600_000);

afterAll(async () => {
  if (measurements.size > 0) {
    const measurement = measured("a record's history");

    console.info(
      [
        "",
        `audit history scale proof — ${SCALE_AUDIT_ENTRY_COUNT} entries over ${SCALE_AUDIT_ENTITY_COUNT} records in the tenant, ${OTHER_MUNICIPALITY_ENTRY_COUNT} outside it`,
        `  a record's history — ${measurement.matched} matched, ${measurement.callMs.toFixed(2)} ms per call (recorded at ${OBSERVED["a record's history"].call})`,
        `    rows   ${measurement.rows.executionMs.toFixed(2)} ms (recorded at ${OBSERVED["a record's history"].rows})  ${indexesUsed(measurement.rows).join(", ") || "no index"}`,
        `    total  ${measurement.total.executionMs.toFixed(2)} ms (recorded at ${OBSERVED["a record's history"].total})  ${indexesUsed(measurement.total).join(", ") || "no index"}`,
      ].join("\n"),
    );
  }

  await closeClient(db);
});

describe("the trail the plans are measured against (§83)", () => {
  it("is a hundred thousand entries in the tenant, and more outside it", async () => {
    const [counted] = (
      await db.execute(
        sql`select
              count(*) filter (where ${auditLogs.municipalityId} = ${municipalityId})::int as tenant,
              count(*) filter (where ${auditLogs.municipalityId} <> ${municipalityId})::int as elsewhere
            from ${auditLogs}`,
      )
    ).rows as { tenant: number; elsewhere: number }[];

    expect(counted?.tenant).toBe(SCALE_AUDIT_ENTRY_COUNT);
    // The rows the tenant predicate has to remove. Without them a query that
    // stopped applying it would look identical (§15, §61).
    expect(counted?.elsewhere).toBe(OTHER_MUNICIPALITY_ENTRY_COUNT);
  });

  it("spreads them over records, so one record's history is an ordinary one", () => {
    expect(measured("a record's history").matched).toBe(
      SCALE_AUDIT_ENTRY_COUNT / SCALE_AUDIT_ENTITY_COUNT,
    );
  });
});

describe("one record's history (§46, §83)", () => {
  it("reaches the page of entries through the municipality-and-entity index", () => {
    const plan = measured("a record's history").rows;

    expect(
      indexesUsed(plan),
      withPlan(`the page of entries must be served by ${ENTITY_INDEX}`, plan),
    ).toContain(ENTITY_INDEX);
    expect(
      scansOf(plan, "audit_logs"),
      withPlan("the tenant's trail must not be scanned", plan),
    ).not.toContain("Seq Scan");
  });

  it("counts the history through the same index rather than reading the trail", () => {
    const plan = measured("a record's history").total;

    expect(
      indexesUsed(plan),
      withPlan(`the total must be served by ${ENTITY_INDEX}`, plan),
    ).toContain(ENTITY_INDEX);
    expect(
      scansOf(plan, "audit_logs"),
      withPlan("the total must not scan the tenant's trail", plan),
    ).not.toContain("Seq Scan");
  });

  it("takes the newest-first order from the index rather than sorting", () => {
    const plan = measured("a record's history").rows;

    /*
      The reason `created_at` and `id` are in the index at all. The three
      columns before them are equality predicates, so the remaining two are the
      index's own order — and `order by created_at desc, id desc` points both
      legs the same way, which PostgreSQL reads backwards. A `Sort` here would
      mean the record's whole history was materialised to answer for twenty of
      it, which is the cost that grows with the record's age.
    */
    expect(
      plan.nodes.map((node) => node.nodeType),
      withPlan("the order must come from the index, not from a sort", plan),
    ).not.toContain("Sort");
  });

  it("is within §82's budget, in the database and in the call", () => {
    const measurement = measured("a record's history");
    const observed = OBSERVED["a record's history"];
    const check = (what: string, actualMs: number, observedMs: number, ceilingMs: number) => {
      const budget = budgetFor(observedMs, ceilingMs);

      expect(
        actualMs,
        `a record's history: ${what} took ${actualMs.toFixed(2)} ms against a budget of ${budget.toFixed(2)} ms ` +
          `(recorded at ${observedMs} ms; the budget is ${REGRESSION_FACTOR}x that, capped at §82's ${ceilingMs} ms)`,
      ).toBeLessThan(budget);
    };

    check("the page of entries", measurement.rows.executionMs, observed.rows, DATABASE_MS);
    check("the total", measurement.total.executionMs, observed.total, DATABASE_MS);
    check("the whole call", measurement.callMs, observed.call, CALL_MS);
  });
});

describe("the tenant predicate is part of the lookup (§15, §61)", () => {
  it("reaches none of another municipality's entries about the same record", async () => {
    /*
      The other municipality's trail is about its *own* entity ids, so this
      asks for one of them from inside the tenant — the shape a stray id takes.
      Nothing comes back, and it comes back through the index rather than after
      a scan that found rows and discarded them.
    */
    const foreign = { entityType: RESIDENT, entityId: auditSubjectId(0, OTHER_SEED) };
    const history = await listEntityAuditLogs(context, db, foreign, FIRST_PAGE);

    expect(history.entries).toEqual([]);
    expect(history.total).toBe(0);
  });

  it("serves a barangay-scoped reader the same history, from the same index", async () => {
    const subject = { entityType: RESIDENT, entityId: subjectId };
    const { result, statements } = await statementsDuring(db, () =>
      listEntityAuditLogs(barangayContext, db, subject, FIRST_PAGE),
    );
    const rows = statements.find(
      (statement) =>
        statement.text.includes('from "audit_logs"') &&
        statement.text.includes('"correlation_id"'),
    );
    const plan = await explain(db, rows!);

    /*
      **The history a barangay administrator is shown is the record's whole
      history**, not the slice of it filed under their own barangay. The
      population spreads a record's fifty entries round-robin across the
      tenant's barangays, so the two totals would differ by a factor of the
      barangay count if the barangay predicate were still on this query — which
      is what makes this an assertion rather than a tautology. It is the same
      ruling `tests/integration/resident-history.test.ts` pins at the route:
      reachability gates a per-entity history, the route proved it with
      `findResidentOrSurvivor` before asking, and `listEntityAuditLogs` is
      `tenantOwned` plus the entity (CODING_STANDARDS 1.2's documented
      exception).
    */
    expect(result.total).toBe(measured("a record's history").matched);

    /*
      And the plan is the municipal reader's plan, for the same reason: the
      statement is now the same statement. The index states every leg of it, so
      there is no `barangay_id` left over as a heap filter.
    */
    expect(
      indexesUsed(plan),
      withPlan(`a barangay reader must still reach ${ENTITY_INDEX}`, plan),
    ).toContain(ENTITY_INDEX);
    expect(
      scansOf(plan, "audit_logs"),
      withPlan("a barangay reader must not scan the trail", plan),
    ).not.toContain("Seq Scan");
  });
});
