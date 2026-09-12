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
  users,
} from "@/db/schema";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import type { AuditTrailQuery } from "@/modules/audit/list-contract";

import {
  explain,
  indexesUsed,
  scansOf,
  statementsDuring,
  type QueryPlan,
} from "./helpers/query-plan";
import {
  ACTOR_LESS_EVERY,
  ACTOR_LESS_ROLE,
  populateAuditTrail,
  SCALE_AUDIT_ENTRY_COUNT,
} from "./helpers/audit-trail-population";

/**
 * **§46's filters are served by indexes, proved rather than asserted** (ticket
 * 107, PRD §46, §82, §83).
 *
 * The acceptance criterion is that "actor and action filters are served by
 * indexes rather than by scanning the tenant's trail", and that is a claim
 * about the *planner*. Nothing in the integration suite could demonstrate it: a
 * handful of rows are a sequential scan whatever the indexes say, and the
 * planner is right to read them all.
 *
 * The three claims are `./audit-history-scale.test.ts`'s and
 * `./resident-registry-scale.test.ts`'s, for their reasons:
 *
 * 1. **The plan names the index**, and by name rather than by the absence of
 *    `Seq Scan` — "no sequential scan" is also true of a plan that reached the
 *    rows through the wrong index, and of one that then sorted the tenant's
 *    whole trail.
 * 2. **The query is the repository's own.** Every statement explained below was
 *    read off `pg`'s entry point during a real `listAuditLogs` call, so a plan
 *    here cannot be a plan for a query written to look good.
 * 3. **The figures are recorded**, so a regression says by how much.
 *
 * **What this file deliberately measures beyond the criterion.** The actor
 * filter has two branches and only one of them is an equality — the other is
 * `actor_id is null and actor_role = …`, which is how §46's unattributable
 * entries are reachable at all — so both are read here, because an index that
 * served the named actor and left the role branch scanning the trail would
 * satisfy a careless reading of the criterion and none of its point. The
 * **barangay** filter is measured too although the criterion does not name it:
 * `audit_logs_municipality_barangay_idx` is also what a barangay-scoped
 * reader's *whole trail* now goes through, which `listAuditLogs`' own comment
 * recorded as uncovered, and that is worth a plan rather than a claim. And
 * `listAuditActors` is measured because it is the one read on §46's viewer
 * whose cost grows with the trail rather than with the page — the honest place
 * to find that out is here.
 *
 * **`ANALYZE` before anything is read**, which is the runbook's standing
 * finding: a bulk load leaves the planner's statistics describing an empty
 * relation, and a plan read before they catch up is a plan for a table
 * PostgreSQL thinks is small (`docs/runbooks/scale-proof.md`).
 *
 * It runs deliberately — `pnpm test:scale`, absent from `pnpm test:run` and
 * from both workflows, kept out by `tests/unit/scale-suite-boundary.test.ts`.
 */

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { listAuditActors, listAuditLogs } = await import("@/modules/audit");
const { auditActorFilterValue } = await import("@/modules/audit/list-contract");

/**
 * §82's ceiling for one statement, in milliseconds, and the wall clock of the
 * whole call — `./audit-history-scale.test.ts`'s two figures, read the same
 * way.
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
  "one actor's entries": { rows: 0.2, total: 1.6, call: 2.0 },
  "the unattributed entries": { rows: 0.2, total: 1.2, call: 2.0 },
  "one action": { rows: 0.2, total: 4.6, call: 3.5 },
  "one barangay": { rows: 0.2, total: 3.0, call: 3.0 },
  "a barangay reader's whole trail": { rows: 0.2, total: 3.0, call: 3.0 },
} as const;

const REGRESSION_FACTOR = 10;
const JITTER_FLOOR_MS = 5;

function budgetFor(observedMs: number, ceilingMs: number): number {
  return Math.min(Math.max(observedMs * REGRESSION_FACTOR, JITTER_FLOOR_MS), ceilingMs);
}

const WARMUPS = 3;
const SAMPLES = 9;

/** The indexes this ticket added, named rather than inferred. */
const ACTOR_INDEX = "audit_logs_municipality_actor_idx";
/** The actor filter's second branch has its own, partial on `actor_id is
 * null` — see the schema for why `actor_role` can be a column of that one and
 * not of the first. */
const UNATTRIBUTED_INDEX = "audit_logs_unattributed_actor_idx";
const ACTION_INDEX = "audit_logs_municipality_action_idx";
const BARANGAY_INDEX = "audit_logs_municipality_barangay_idx";

/**
 * A second municipality's trail, which the tenant must never read.
 *
 * Half the size of the tenant's own and not a token handful, for
 * `./audit-history-scale.test.ts`'s reason: its job is to make
 * `WHERE municipality_id = $1` a predicate that *removes* something, so a
 * query that had quietly stopped applying it would not return the same rows in
 * the same time under the same plan (§15, §61, CODING_STANDARDS 1.2).
 */
const OTHER_MUNICIPALITY_ENTRY_COUNT = 50_000;
const OTHER_SEED = "other";

const READ = "org:audit:read";

/**
 * How many people the tenant's trail is attributed to.
 *
 * Small, because a municipality's staff is: §56's roster is tens of people,
 * and a filter that narrowed a hundred thousand entries to a thousandth of
 * themselves would be measuring an unrealistically selective predicate.
 */
const ACTOR_COUNT = 8;

const CLERK_ID_PREFIX = "user_2scaleactor";

let municipalityId = "";
let barangayIds: string[] = [];
let actorIds: string[] = [];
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

/** A query as the contract parses one, with the window and no filter — what
 * each case below narrows from. */
function trailQuery(filters: Partial<AuditTrailQuery> = {}): AuditTrailQuery {
  return {
    ...FIRST_PAGE,
    actor: undefined,
    action: undefined,
    entityType: undefined,
    barangayId: undefined,
    recordedFrom: undefined,
    recordedTo: undefined,
    ...filters,
  };
}

/** One query, driven through the repository, explained and timed — the order
 * `./resident-registry-scale.test.ts` explains. */
async function measure(
  label: keyof typeof OBSERVED,
  query: AuditTrailQuery,
  as: ScopedRequestContext = context,
): Promise<void> {
  const { result, statements } = await statementsDuring(db, () => listAuditLogs(as, db, query));

  const overAudit = statements.filter((statement) =>
    statement.text.includes('from "audit_logs"'),
  );
  /*
    The page of rows and the total, told apart by what they select rather than
    by the order they were sent in: they are issued concurrently
    (`Promise.all` in `listAuditLogs`), so nothing guarantees which the driver
    saw first.
  */
  const rows = overAudit.find((statement) => statement.text.includes('"correlation_id"'));
  const total = overAudit.find((statement) => statement.text.includes("count("));

  expect(rows, `${label}: no page-of-rows statement was sent`).toBeDefined();
  expect(total, `${label}: no total statement was sent`).toBeDefined();

  const samples: number[] = [];

  for (let run = 0; run < WARMUPS + SAMPLES; run += 1) {
    const started = performance.now();

    await listAuditLogs(as, db, query);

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

const clerkIdOf = (index: number) => `${CLERK_ID_PREFIX}${index}`;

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

  /*
    Real mirror rows, because the actor filter resolves a Clerk id through
    `users` inside the tenant predicate: ids naming nobody would make the
    subquery empty, and the plan would be a plan for no rows — fast, and about
    nothing.
  */
  const mirrored = await db
    .insert(users)
    .values(
      Array.from({ length: ACTOR_COUNT }, (_, index) => ({
        municipalityId,
        clerkOrgId: "org_2sanroque",
        clerkUserId: clerkIdOf(index),
        role: "org:barangay_employee",
        barangayId: barangayIds[index % barangayIds.length]!,
        // Required by the mirror's own schema: §16.2 records when Clerk last
        // asserted the membership, and there is no default for it.
        lastEventAt: new Date(),
      })),
    )
    .returning();

  actorIds = mirrored.map((row) => row.id);

  const otherId = await idOf(other!.municipality.psgcCode);

  await populateAuditTrail(db, { municipalityId, barangayIds, actorIds });
  await populateAuditTrail(db, {
    municipalityId: otherId,
    barangayIds: await barangaysOf(otherId),
    count: OTHER_MUNICIPALITY_ENTRY_COUNT,
    seed: OTHER_SEED,
  });

  /*
    The runbook's standing finding, applied rather than rediscovered — and this
    ticket's own sharpening of it.

    `ANALYZE` alone is what `./audit-history-scale.test.ts` runs, and it is not
    enough here. Statistics are half the problem: a bulk load also leaves every
    page of the table unset in the **visibility map**, and an index-only scan
    is only index-*only* when the map says a page is all-visible. Until then
    every index entry costs a heap fetch, the planner prices the index above
    reading the table, and the counts below come back as parallel sequential
    scans — which is exactly what the trail's *counts* must not be, since a
    count has to examine every matching row rather than a page of them.

    `VACUUM ANALYZE`, then, and a real deployment gets the same thing from
    autovacuum. It is the same finding `docs/runbooks/scale-proof.md` records
    for the registry's `pg_trgm` indexes, read onto an append-only table where
    it bites the counts instead of the search.
  */
  await db.execute(sql`vacuum analyze audit_logs`);
  await db.execute(sql`analyze users`);

  /**
   * A municipal employee's context, built directly rather than resolved from a
   * request, as the suites beside this one build one: the subject is the query
   * the repository sends, and the pipeline that would resolve this context is
   * exercised at the route seam by
   * `tests/integration/audit-trail-filters.test.ts`.
   */
  context = {
    municipalityId,
    clerkUserId: "user_2scale",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: "org:municipal_employee",
    permissions: [READ],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "0192f0c9-0000-7000-8000-000000000107",
    ipAddress: null,
    userAgent: null,
  };
  barangayContext = {
    ...context,
    clerkUserId: "user_2scalebarangay",
    actorRole: "org:barangay_admin",
    scope: { kind: "BARANGAY", barangayId: barangayIds[0]! },
  };

  await measure(
    "one actor's entries",
    trailQuery({
      actor: auditActorFilterValue({ kind: "USER", clerkUserId: clerkIdOf(0) }),
    }),
  );
  await measure(
    "the unattributed entries",
    trailQuery({ actor: auditActorFilterValue({ kind: "ROLE", role: ACTOR_LESS_ROLE }) }),
  );
  await measure("one action", trailQuery({ action: "resident.archived" }));
  await measure("one barangay", trailQuery({ barangayId: barangayIds[1]! }));
  await measure("a barangay reader's whole trail", trailQuery(), barangayContext);
}, 600_000);

afterAll(async () => {
  if (measurements.size > 0) {
    console.info(
      [
        "",
        `audit filter scale proof — ${SCALE_AUDIT_ENTRY_COUNT} entries in the tenant, ${OTHER_MUNICIPALITY_ENTRY_COUNT} outside it`,
        ...(Object.keys(OBSERVED) as (keyof typeof OBSERVED)[]).map((label) => {
          const measurement = measured(label);

          return [
            `  ${label} — ${measurement.matched} matched, ${measurement.callMs.toFixed(2)} ms per call (recorded at ${OBSERVED[label].call})`,
            `    rows   ${measurement.rows.executionMs.toFixed(2)} ms (recorded at ${OBSERVED[label].rows})  ${indexesUsed(measurement.rows).join(", ") || "no index"}`,
            `    total  ${measurement.total.executionMs.toFixed(2)} ms (recorded at ${OBSERVED[label].total})  ${indexesUsed(measurement.total).join(", ") || "no index"}`,
          ].join("\n");
        }),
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

  it("attributes most of it and leaves §46's unattributable share behind", () => {
    // Both halves of the actor filter have something to find. A trail in which
    // every entry named somebody would let the role branch be "proved" against
    // no rows at all.
    expect(measured("one actor's entries").matched).toBeGreaterThan(0);
    expect(measured("the unattributed entries").matched).toBe(
      SCALE_AUDIT_ENTRY_COUNT / ACTOR_LESS_EVERY,
    );
  });
});

/**
 * The criterion, in two halves — because the filter has two branches and only
 * one of them is an equality.
 */
describe("the actor filter is served by an index (§46, §83)", () => {
  it("reaches one person's entries through the municipality-and-actor index", () => {
    const plan = measured("one actor's entries").rows;

    expect(
      indexesUsed(plan),
      withPlan(`one actor's entries must be served by ${ACTOR_INDEX}`, plan),
    ).toContain(ACTOR_INDEX);
    expect(
      scansOf(plan, "audit_logs"),
      withPlan("the tenant's trail must not be scanned", plan),
    ).not.toContain("Seq Scan");
  });

  it("counts them through the same index rather than reading the trail", () => {
    const plan = measured("one actor's entries").total;

    expect(
      indexesUsed(plan),
      withPlan(`the total must be served by ${ACTOR_INDEX}`, plan),
    ).toContain(ACTOR_INDEX);
    expect(
      scansOf(plan, "audit_logs"),
      withPlan("the total must not scan the tenant's trail", plan),
    ).not.toContain("Seq Scan");
  });

  it("reaches §46's unattributable entries through the partial index for them", () => {
    /*
      The branch's own index, and the reason there are two. `actor_id is null`
      is an indexable condition on the first index's second leg, so the *page*
      could be found through it — but `actor_role` is not a column of that
      index, so every entry the null range found needed a heap visit to test
      the role, and PostgreSQL priced the count above reading the table:
      before `audit_logs_unattributed_actor_idx` existed, this filter's total
      was a parallel sequential scan of every tenant's rows. The partial index
      absorbs the null test into its `WHERE` and carries `actor_role` as the
      equality, which is what makes both halves index conditions.
    */
    const measurement = measured("the unattributed entries");

    for (const [what, plan] of [
      ["the page of entries", measurement.rows],
      ["the total", measurement.total],
    ] as const) {
      expect(
        indexesUsed(plan),
        withPlan(`${what} must be served by ${UNATTRIBUTED_INDEX}`, plan),
      ).toContain(UNATTRIBUTED_INDEX);
      expect(
        scansOf(plan, "audit_logs"),
        withPlan(`${what} must not be found by a scan`, plan),
      ).not.toContain("Seq Scan");
    }
  });

  it("takes the newest-first order from the index rather than sorting", () => {
    /*
      The reason `created_at` and `id` are in the index at all. With
      `municipality_id` and `actor_id` fixed by equality, the remaining two are
      the index's own order — and `order by created_at desc, id desc` points
      both legs the same way, which PostgreSQL reads backwards. A `Sort` here
      would mean one person's whole trail materialised to answer for twenty of
      it, which is the cost that grows with their tenure.
    */
    for (const label of ["one actor's entries", "the unattributed entries"] as const) {
      const plan = measured(label).rows;

      expect(
        plan.nodes.map((node) => node.nodeType),
        withPlan(`${label}: the order must come from the index, not from a sort`, plan),
      ).not.toContain("Sort");
    }
  });
});

describe("the action filter is served by an index (§46, §83)", () => {
  it("reaches one action's entries through the municipality-and-action index", () => {
    const plan = measured("one action").rows;

    expect(
      indexesUsed(plan),
      withPlan(`one action's entries must be served by ${ACTION_INDEX}`, plan),
    ).toContain(ACTION_INDEX);
    expect(
      scansOf(plan, "audit_logs"),
      withPlan("the tenant's trail must not be scanned", plan),
    ).not.toContain("Seq Scan");
  });

  it("counts them through the same index, and takes the order from it", () => {
    const measurement = measured("one action");

    expect(
      indexesUsed(measurement.total),
      withPlan(`the total must be served by ${ACTION_INDEX}`, measurement.total),
    ).toContain(ACTION_INDEX);
    expect(
      measurement.rows.nodes.map((node) => node.nodeType),
      withPlan("the order must come from the index, not from a sort", measurement.rows),
    ).not.toContain("Sort");
  });
});

/**
 * Not one of the ticket's named criteria, and measured anyway — see the note
 * at the top. `audit_logs_municipality_barangay_idx` is what a barangay-scoped
 * reader's *whole trail* goes through now, which `listAuditLogs`' comment
 * recorded as uncovered by any index before this ticket.
 */
describe("the barangay filter, and the scope that shares its index (§22.1, §46)", () => {
  it("reaches one unit's entries through the municipality-and-barangay index", () => {
    const plan = measured("one barangay").rows;

    expect(
      indexesUsed(plan),
      withPlan(`one barangay's entries must be served by ${BARANGAY_INDEX}`, plan),
    ).toContain(BARANGAY_INDEX);
    expect(
      scansOf(plan, "audit_logs"),
      withPlan("the tenant's trail must not be scanned", plan),
    ).not.toContain("Seq Scan");
  });

  it("serves a barangay-scoped reader's unfiltered trail with the same index", () => {
    const measurement = measured("a barangay reader's whole trail");

    expect(
      indexesUsed(measurement.rows),
      withPlan(`a barangay reader's page must be served by ${BARANGAY_INDEX}`, measurement.rows),
    ).toContain(BARANGAY_INDEX);
    expect(
      indexesUsed(measurement.total),
      withPlan(`a barangay reader's total must be served by ${BARANGAY_INDEX}`, measurement.total),
    ).toContain(BARANGAY_INDEX);
    expect(
      measurement.rows.nodes.map((node) => node.nodeType),
      withPlan("the order must come from the index, not from a sort", measurement.rows),
    ).not.toContain("Sort");
  });

  it("answers a barangay-scoped reader naming another unit with nothing, in the database", async () => {
    const narrowed = await listAuditLogs(
      barangayContext,
      db,
      trailQuery({ barangayId: barangayIds[1]! }),
    );

    // `actorScoped` has already added their own barangay, so the filter is the
    // intersection of two units — which is empty, and is empty because the
    // query said so rather than because a page was filtered after the fact
    // (§22.1, §61, CODING_STANDARDS 1.2).
    expect(narrowed.entries).toEqual([]);
    expect(narrowed.total).toBe(0);
  });
});

describe("every filter is within §82's budget", () => {
  it.each(Object.keys(OBSERVED) as (keyof typeof OBSERVED)[])("%s", (label) => {
    const measurement = measured(label);
    const observed = OBSERVED[label];
    const check = (what: string, actualMs: number, observedMs: number, ceilingMs: number) => {
      const budget = budgetFor(observedMs, ceilingMs);

      expect(
        actualMs,
        `${label}: ${what} took ${actualMs.toFixed(2)} ms against a budget of ${budget.toFixed(2)} ms ` +
          `(recorded at ${observedMs} ms; the budget is ${REGRESSION_FACTOR}x that, capped at §82's ${ceilingMs} ms)`,
      ).toBeLessThan(budget);
    };

    check("the page of entries", measurement.rows.executionMs, observed.rows, DATABASE_MS);
    check("the total", measurement.total.executionMs, observed.total, DATABASE_MS);
    check("the whole call", measurement.callMs, observed.call, CALL_MS);
  });
});

/**
 * The one read on §46's viewer whose cost grows with the trail rather than
 * with the page, measured rather than argued (`listAuditActors`).
 *
 * PostgreSQL has no loose index scan, so the distinct over the tenant's
 * actors reads the tenant's slice of the index and aggregates it. What is
 * asserted here is that it is the *index* slice and not the table, and that
 * the whole call stays inside §82's page budget — the viewer issues it
 * concurrently with the page it decorates, so it costs no round trip of its
 * own but it does have to finish.
 */
describe("the actor options a reader is offered (§46)", () => {
  it("reads the tenant's actors through an index rather than by scanning the table", async () => {
    const { result, statements } = await statementsDuring(db, () =>
      listAuditActors(context, db),
    );
    const distincts = statements.filter(
      (statement) =>
        statement.text.includes('from "audit_logs"') && statement.text.includes("distinct"),
    );

    /*
      Two, and the split is the subject of this case rather than an
      implementation detail: `actor_role` is in no index, so one distinct over
      the pair has to read the heap and PostgreSQL answers it with a parallel
      sequential scan of the whole table — every tenant's rows, not this one's.
      Asked separately, each half stays inside the tenant's own index slice.
    */
    expect(distincts, "the roster must be two statements, not one over the pair").toHaveLength(2);

    for (const statement of distincts) {
      const plan = await explain(db, statement);

      expect(
        scansOf(plan, "audit_logs"),
        withPlan("the actor roster must not scan the table", plan),
      ).not.toContain("Seq Scan");
      /*
        One statement per index: the attributed half is an index-only scan of
        `ACTOR_INDEX`'s tenant slice, and the unattributed half is the partial
        index, which is the population it is over. Either answers this case —
        what it rules out is a plan served by neither.
      */
      expect(
        indexesUsed(plan).filter(
          (name) => name === ACTOR_INDEX || name === UNATTRIBUTED_INDEX,
        ),
        withPlan(
          `the actor roster must be served by ${ACTOR_INDEX} or ${UNATTRIBUTED_INDEX}`,
          plan,
        ),
      ).not.toHaveLength(0);
    }

    // Every mirrored actor, and §46's unattributable capacity beside them.
    expect(result.filter((option) => option.kind === "USER")).toHaveLength(ACTOR_COUNT);
    expect(result.filter((option) => option.kind === "ROLE")).toEqual([
      { kind: "ROLE", role: ACTOR_LESS_ROLE },
    ]);
  });

  it("stays inside the page budget it runs beside", async () => {
    const samples: number[] = [];

    for (let run = 0; run < WARMUPS + SAMPLES; run += 1) {
      const started = performance.now();

      await listAuditActors(context, db);

      if (run >= WARMUPS) {
        samples.push(performance.now() - started);
      }
    }

    const callMs = median(samples);

    expect(
      callMs,
      `the actor roster took ${callMs.toFixed(2)} ms against §82's ${CALL_MS} ms page budget`,
    ).toBeLessThan(CALL_MS);
  });
});
